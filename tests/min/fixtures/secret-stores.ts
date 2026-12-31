import "./home-guard.ts";
// Driver for the secrets broker's stores (#1007: loki-ts/src/ship/secret_stores.ts, secrets.ts testValues, the masking seam in engine10/stages/prove.ts).
// New file: six lanes write their legs at once and tests/min/fixtures/ship.ts has one owner. Hermetic: a throwaway HOME, stand-in programs on the PATH
// (a vault script, a kubectl), no real account. Every pass of a stand-in is named "stand-in". Prints "PASS <leg>", "FAIL <leg>: <why>" or "SKIP <leg>: <why>".
// Usage: HOME=<tmp>/home bun secret-stores.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
const HOME = process.env["HOME"]!;
if (!HOME.startsWith(T)) {
  console.log(`FAIL home guard: ${HOME} is not under ${T}`);
  process.exit(1);
}
delete process.env["LOKI_E10_STAGE"];
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const stores = await import(src("ship/secret_stores.ts"));
const secrets = await import(src("ship/secrets.ts"));

const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name}`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.split("\n").slice(0, 3).join(" / ").slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};
const VALUE = `cnry-${randomBytes(9).toString("hex")}`; // made here, so no cached copy of this file holds it
const read = (p: string): string => (existsSync(p) ? readFileSync(p, "utf8") : "");
const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
let n = 0;
const mkRepo = (): string => {
  const dir = join(T, `repo-${++n}`);
  mkdirSync(join(dir, ".loki"), { recursive: true });
  git(dir, "init", "-q");
  writeFileSync(join(dir, "app.js"), `// app ${n}\n`);
  git(dir, "add", "app.js");
  git(dir, "commit", "-qm", "first");
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { targets: [{ name: "web", environments: ["preview", "staging", "production"], provider: "rehearsal" }] } }));
  return dir;
};
const ledger = await import(src("ship/ledger.ts"));
const box = (dir: string, environment = "preview") => ({ recordDir: ledger.shipRecordDir(dir), target: "web", environment });

// ---- the stand-ins ----
const BIN = join(T, "standin-bin");
const STATE = join(T, "standin-state");
mkdirSync(BIN, { recursive: true });
mkdirSync(STATE, { recursive: true });
/** A company vault of the command store's shape. fail: how many calls fail first; forget: a get after it finds nothing and drops the key. Each call waits a moment and records its own command line. */
writeFileSync(join(BIN, "stand-in-vault"), `#!/usr/bin/env bash
D="$LOKI_SECRET_STANDIN_DIR"; op="$1"; key="$2"; f="$D/v-$(printf %s "$key" | shasum | cut -c1-16)"
echo "$op" >> "$D/calls"; ps -o args= -p $$ >> "$D/argv"; sleep 0.05
if [ -s "$D/fail" ]; then c=$(cat "$D/fail"); if [ "$c" -gt 0 ]; then echo $((c - 1)) > "$D/fail"; echo "vault is sealed" >&2; exit 1; fi; fi
case "$op" in
  get) [ -f "$f" ] || exit 3; if [ -f "$D/forget" ]; then rm -f "$f"; exit 3; fi; cat "$f" ;;
  put) cat > "$f" ;;
  delete) rm -f "$f" ;;
esac
`);
chmodSync(join(BIN, "stand-in-vault"), 0o755);
/** A kubectl for the three verbs the kubernetes store uses; secrets are kept as files named by the secret's name. */
writeFileSync(join(BIN, "kubectl"), `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const D = process.env.LOKI_SECRET_STANDIN_DIR, a = process.argv.slice(2);
appendFileSync(D + "/argv", spawnSync("ps", ["-o", "args=", "-p", String(process.pid)], { encoding: "utf8" }).stdout);
const verb = a[2], name = a[verb === "apply" ? 99 : 4], f = (nm) => D + "/k-" + nm;
if (existsSync(D + "/fail") && Number(readFileSync(D + "/fail", "utf8")) > 0) { writeFileSync(D + "/fail", String(Number(readFileSync(D + "/fail", "utf8")) - 1)); console.error("the connection to the server was refused"); process.exit(1); }
if (verb === "apply") { const m = JSON.parse(await Bun.stdin.text()); writeFileSync(f(m.metadata.name), m.data.doc); console.log("secret/" + m.metadata.name + " configured"); }
else if (verb === "get") { if (!existsSync(f(name))) { console.error('Error from server (NotFound): secrets "' + name + '" not found'); process.exit(1); } process.stdout.write(readFileSync(f(name), "utf8")); }
else if (verb === "delete") { rmSync(f(name), { force: true }); }
else process.exit(2);
`);
chmodSync(join(BIN, "kubectl"), 0o755);
process.env["PATH"] = `${BIN}:${process.env["PATH"]}`;
const fresh = (): string => {
  const d = join(STATE, `s${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const withStore = (kind: string, d: string) => ({ ...process.env, LOKI_SECRET_STORE: kind, LOKI_SECRET_STAND_IN: "1", LOKI_SECRET_WAIT_MS: "10", LOKI_SECRET_STANDIN_DIR: d, LOKI_SECRET_COMMAND: join(BIN, "stand-in-vault") }) as NodeJS.ProcessEnv;

await leg("S1 the file store conforms and keeps the layout and modes of the old file code", () => {
  const dir = mkRepo();
  const s = stores.secretStore(process.env);
  eq([s.name, s.standIn, stores.secretStoreConformance(s)], ["file", false, []], "conformance");
  secrets.putSecret(box(dir), { name: "API_KEY", value: VALUE, steps: ["tests"], by: "Dana", lifetime_s: null });
  const f = secrets.storeFile(box(dir));
  eq([f.startsWith(join(HOME, ".loki", "secrets")), statSync(f).mode & 0o777, statSync(join(f, "..")).mode & 0o777, read(f).includes(VALUE)], [true, 0o600, 0o700, false], "layout");
  eq(secrets.secretsFor(box(dir), "tests"), { API_KEY: VALUE }, "the broker reads it back through the store");
});
await leg("S1b LOKI_SECRET_HOME moves the file store and its sealing key together, and a new HOME still reads them (A4-2)", () => {
  const dir = mkRepo(), vol = fresh();
  const env = { ...process.env, LOKI_SECRET_HOME: vol } as NodeJS.ProcessEnv;
  secrets.putSecret(box(dir), { name: "API_KEY", value: VALUE, steps: ["tests"], by: "Dana", lifetime_s: null }, env);
  eq([secrets.storeFile(box(dir), env).startsWith(join(vol, "secrets")), statSync(join(vol, "keys", "secrets.key")).mode & 0o777], [true, 0o600], "both on the volume");
  eq(secrets.secretsFor(box(dir), "tests", { ...env, HOME: fresh() }), { API_KEY: VALUE }, "a replaced pod reads it back");
});
await leg("S2 the command store (stand-in vault) conforms, retries a failing call, and fails closed with one sentence", () => {
  const d = fresh();
  const env = withStore("command", d);
  const s = stores.secretStore(env);
  eq([s.name, s.standIn], ["command", true], "named a stand-in");
  eq(stores.secretStoreConformance(s), [], "conformance");
  s.write("repo%2Fx/web.preview", "doc-1\n");
  writeFileSync(join(d, "calls"), "");
  writeFileSync(join(d, "fail"), "2");
  eq(s.read("repo%2Fx/web.preview"), "doc-1\n", "two failures, the third try answers");
  eq(read(join(d, "calls")).split("\n").filter(Boolean).length, 3, "three calls");
  writeFileSync(join(d, "fail"), "99");
  let said = "";
  try { s.read("repo%2Fx/web.preview"); } catch (e) { said = (e as Error).message; }
  yes(/did not answer after 3 tries, so no value was given/.test(said) && !said.includes("\n"), `the sentence: ${said}`);
  const dir = mkRepo();
  const putEnv = withStore("command", fresh());
  secrets.putSecret(box(dir), { name: "API_KEY", value: VALUE, steps: ["tests"], by: "Dana", lifetime_s: null }, putEnv);
  writeFileSync(join(putEnv["LOKI_SECRET_STANDIN_DIR"]!, "fail"), "99");
  let gave: unknown = "something";
  try { gave = secrets.secretsFor(box(dir), "tests", putEnv); } catch (e) { gave = (e as Error).message; }
  yes(typeof gave === "string" && /no value was given/.test(gave), `the broker gave nothing and said why: ${JSON.stringify(gave)}`);
});
await leg("S3 the command store: a vault that forgets a key reads as nothing, not as an error", () => {
  const d = fresh();
  const s = stores.secretStore(withStore("command", d));
  s.write("repo%2Fx/web.preview", "doc-2\n");
  writeFileSync(join(d, "forget"), "1");
  eq(s.read("repo%2Fx/web.preview"), null, "forgotten");
  eq(s.read("repo%2Fx/other.preview"), null, "never had");
});
await leg("S4 the kubernetes store (stand-in kubectl on the PATH) conforms and retries", () => {
  const d = fresh();
  const s = stores.secretStore(withStore("kubernetes", d));
  eq([s.name, s.standIn], ["kubernetes", true], "named a stand-in");
  eq(stores.secretStoreConformance(s), [], "conformance");
  s.write("repo%2Fx/web.preview", "doc-3\n");
  writeFileSync(join(d, "fail"), "2");
  eq(s.read("repo%2Fx/web.preview"), "doc-3\n", "two refusals, then the answer");
  writeFileSync(join(d, "fail"), "99");
  let said = "";
  try { s.read("repo%2Fx/web.preview"); } catch (e) { said = (e as Error).message; }
  yes(/did not answer after 3 tries, so no value was given/.test(said), `the sentence: ${said}`);
});
const keychainTool = process.platform === "darwin" ? "security" : "secret-tool";
const keychainThere = spawnSync("sh", ["-c", `command -v ${keychainTool}`], { encoding: "utf8" }).status === 0;
if (!keychainThere || (process.platform === "darwin" && process.env["LOKI_TEST_KEYCHAIN"] !== "1")) {
  lines.push(`SKIP S5 keychain: ${keychainThere ? "security would write to the login keychain; set LOKI_TEST_KEYCHAIN=1 to run it" : `${keychainTool} is not installed here`}`);
} else {
  await leg("S5 the keychain store conforms where the tool is there", () => eq(stores.secretStoreConformance(stores.secretStore({ ...process.env, LOKI_SECRET_STORE: "keychain" })), [], "conformance"));
}
await leg("S6 a stored value and a document are never in the command line of the child, on any store", () => {
  for (const kind of ["command", "kubernetes"]) {
    const d = fresh(), env = withStore(kind, d), dir = mkRepo();
    secrets.putSecret(box(dir), { name: "API_KEY", value: VALUE, steps: ["tests"], by: "Dana", lifetime_s: null }, env);
    eq(secrets.secretsFor(box(dir), "tests", env), { API_KEY: VALUE }, `${kind} reads it back`);
    const argv = read(join(d, "argv"));
    yes(argv.length > 0, `${kind}: the stand-in recorded its command lines`);
    yes(!argv.includes(VALUE) && !argv.includes("entries") && !argv.includes(Buffer.from(VALUE).toString("base64")), `${kind}: a command line held the value or the document: ${argv.slice(0, 200)}`);
  }
});
const mkRepoNoPolicy = (): string => {
  const dir = join(T, `repo-${++n}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  return dir;
};
await leg("S7 testValues gives the tests-step values of preview and staging, never production", () => {
  const dir = mkRepo();
  const put = (environment: string, name: string, steps: string[], value: string, life: number | null) => secrets.putSecret(box(dir, environment), { name, value, steps, by: "Dana", lifetime_s: life });
  put("preview", "PREVIEW_DB", ["tests"], `${VALUE}-p`, null);
  put("staging", "STAGING_DB", ["tests", "checks"], `${VALUE}-s`, null);
  put("preview", "DEPLOY_ONLY", ["deploy"], `${VALUE}-d`, null);
  put("production", "PROD_KEY", ["deploy"], `${VALUE}-x`, 3600);
  eq(secrets.testValues(dir), { PREVIEW_DB: `${VALUE}-p`, STAGING_DB: `${VALUE}-s` }, "preview and staging, tests step only");
  let refused = "";
  try { put("production", "PROD_TEST", ["tests"], `${VALUE}-t`, 3600); } catch (e) { refused = (e as Error).message; }
  yes(refused.includes("never given to tests"), "a production secret for tests is refused");
  eq(secrets.testValues(mkRepoNoPolicy()), {}, "no targets, no values");
});
await leg("S8 a check script that prints its value leaves only [NAME] in what the pass kept", async () => {
  const { runPass, valuesOf } = await import(src("engine10/stages/prove.ts"));
  const dir = mkRepo();
  secrets.putSecret(box(dir), { name: "SERVICE_TOKEN", value: VALUE, steps: ["tests"], by: "Dana", lifetime_s: null });
  const proof = join(T, `proof-${++n}`), out = join(T, `out-${n}`);
  mkdirSync(proof, { recursive: true });
  writeFileSync(join(proof, "setup.sh"), "exit 0\n");
  writeFileSync(join(proof, "teardown.sh"), "exit 0\n");
  writeFileSync(join(proof, "ask-q1.sh"), 'echo "token is $SERVICE_TOKEN"; echo "$SERVICE_TOKEN" > "$PROVE_DIR/kept.txt"; [ -n "$SERVICE_TOKEN" ] || exit 9\nexit 0\n');
  const r = await runPass(dir, proof, out, ["q1"], new AbortController().signal, { values: valuesOf(dir, proof).values, scriptS: 20, passS: 60, runDir: proof });
  eq(r.asks["q1"].exit, 0, "the script got the value");
  const kept = [read(join(out, "ask-q1.log")), read(join(proof, "kept.txt")), r.asks["q1"].tail].join("\n");
  yes(!kept.includes(VALUE), `the value is in what was kept: ${kept.slice(0, 200)}`);
  yes(kept.includes("[SERVICE_TOKEN]"), `[NAME] is not there: ${kept.slice(0, 200)}`);
  yes(!readdirSync(proof).some((f) => read(join(proof, f)).includes(VALUE)), "no file of the folder holds it");
});

/** The prove stage on a repository with a committed policy and the same commit as head and base, so nothing may be proved. The prover already finished: its fixed
 *  asks and scripts are reused, so no model session is started. */
const sameCommit = async (stored: Record<string, string>, scripts: Record<string, string>, o: { spoil?: boolean; whileBase?: (out: string, stop: () => void) => Promise<void> } = {}) => {
  const { proveStage, PROVE_DIR } = await import(src("engine10/stages/prove.ts")), { withheldPath } = await import(src("util/withheld.ts"));
  const dir = mkRepo();
  git(dir, "add", "-f", ".loki/policies.json");
  git(dir, "commit", "-qm", "policy");
  for (const [name, value] of Object.entries(stored)) secrets.putSecret(box(dir), { name, value, steps: ["tests"], by: "Dana", lifetime_s: null });
  if (o.spoil) writeFileSync(secrets.storeFile(box(dir)), "not a document\n");
  const runDir = join(T, `run-${++n}`), proof = withheldPath(runDir, PROVE_DIR), stop = new AbortController();
  mkdirSync(runDir, { recursive: true }); mkdirSync(proof, { recursive: true });
  const ctx = { runDir, repoDir: dir, runId: `r-${n}`, baseSha: git(dir, "rev-parse", "HEAD"), provider: "claude", model: "sonnet", clock: { now: () => Date.now() }, outputs: () => ({ intake: { source: "issue", task: "It answers" } }), emit: () => undefined, sessions: { run: () => { throw new Error("a model session was started"); } } };
  const files = { "setup.sh": "exit 0\n", "teardown.sh": "exit 0\n", "prover.done": JSON.stringify({ asks: [{ id: "1", text: "It answers" }] }), ...scripts };
  for (const [f, t] of Object.entries(files)) writeFileSync(join(proof, f), t);
  const [r] = await Promise.all([proveStage.run(ctx, stop.signal), o.whileBase?.(join(proof, "run-base"), () => stop.abort())]);
  for (const [f, t] of Object.entries(files)) eq(read(join(proof, f)), t, `${f} is as the prover wrote it`);
  const rec = r.data as { base: string; notes: string[]; asks: { head: { exit: number }; base: { exit: number }; result: string; reason: string }[] }, a = rec.asks[0]!;
  return { saw: [rec.base, a.head.exit, a.base.exit, a.result], reason: a.reason, notes: rec.notes };
};
await leg("S9 the prove stage gives head and base the same values, with a committed policy: an ask that also passes on base is not proved", async () => {
  const r = await sameCommit({ SERVICE_TOKEN: VALUE }, { "ask-1.sh": '[ -n "$SERVICE_TOKEN" ] || { echo "no token"; exit 9; }\nexit 0\n' });
  eq(r.saw, ["run", 0, 0, "not proved"], `the same commit on both sides (${r.reason})`);
});
await leg("S11 the prover's files are the same for both passes: a word of a stored value, or a line that looks like a secret, in one of them does not break the run on base", async () => {
  const shape = await sameCommit({ SERVICE_TOKEN: VALUE }, { "ask-1.sh": 'TOKEN=$(printf ok)\n[ "$TOKEN" = ok ] || exit 9\nexit 0\n' });
  eq(shape.saw, ["run", 0, 0, "not proved"], `a line that looks like a secret (${shape.reason})`);
  const word = await sameCommit({ DB_USER: "postgres" }, { "setup.sh": 'user=postgres\n[ "$user" = "$DB_USER" ] && grep -q "^postgres$" "$PROVE_DIR/users.txt"\n', "users.txt": "postgres\n", "ask-1.sh": "exit 0\n" });
  eq(word.saw, ["run", 0, 0, "not proved"], `a stored word in setup.sh and in a file it reads (${word.reason})`);
});
await leg("S12 a run on base that is stopped half way proves nothing: the ask is not proved and says why", async () => {
  const r = await sameCommit({}, { "ask-1.sh": 'case "$PROVE_ROOT" in */repo-*) exit 0 ;; esac\nsleep 60\n' }, { whileBase: async (out, stop) => { for (let i = 0; i < 600 && !existsSync(join(out, "ask-1.log")); i++) await Bun.sleep(50); stop(); } });
  eq([r.saw[2], r.saw[3]], ["not run", "not proved"], "the ask");
  yes(r.reason.includes("stopped before this check"), `the reason: ${r.reason}`);
});
await leg("S13 stored test values that cannot be read are named in the run's notes", async () => {
  const r = await sameCommit({ SERVICE_TOKEN: VALUE }, { "ask-1.sh": '[ -n "$SERVICE_TOKEN" ] || exit 9\nexit 0\n' }, { spoil: true });
  eq(r.saw[3], "not proved", "the ask");
  yes(r.notes.some((x) => x.startsWith("prove: the test values stored for this repository could not be read")), `the notes: ${JSON.stringify(r.notes)}`);
});

const stoppedServer = async (): Promise<void> => {
  const { runPass } = await import(src("engine10/stages/prove.ts"));
  const dir = mkRepo(), proof = join(T, `proof-${++n}`), out = join(T, `out-${n}`);
  mkdirSync(proof, { recursive: true });
  writeFileSync(join(proof, "server.ts"), 'import { appendFileSync } from "node:fs";\nprocess.on("SIGTERM", () => { appendFileSync(process.env.PROVE_DIR + "/server.log", "bye " + process.env.SERVICE_TOKEN + "\\n"); process.exit(0); });\nappendFileSync(process.env.PROVE_DIR + "/server.log", "up\\n");\nsetInterval(() => {}, 1000);\n');
  writeFileSync(join(proof, "setup.sh"), `"${process.execPath}" -e 'require("child_process").spawn(process.execPath, [process.env.PROVE_DIR + "/server.ts"], { detached: true, stdio: "ignore" }).unref()'\nfor i in $(seq 1 50); do [ -f "$PROVE_DIR/server.log" ] && exit 0; sleep 0.1; done\nexit 1\n`);
  writeFileSync(join(proof, "teardown.sh"), "exit 0\n");
  writeFileSync(join(proof, "ask-q1.sh"), "exit 0\n");
  const r = await runPass(dir, proof, out, ["q1"], new AbortController().signal, { values: { SERVICE_TOKEN: VALUE }, scriptS: 20, passS: 60, runDir: proof });
  eq([r.setup.exit, r.asks["q1"].exit], [0, 0], "the pass");
  eq(read(join(proof, "server.log")), "up\nbye [SERVICE_TOKEN]\n", "what the server wrote as it stopped");
};
await leg("S10 a value a server writes as it is stopped is masked too", stoppedServer);
// A clock correction moves `ps lstart` by a second for a process that did not change. The stand-in dates every single-process reading differently from the list.
const corrected = "S10b the server is still stopped, and its last words masked, when ps dates it differently the second time";
if (!existsSync("/proc/self/stat")) lines.push(`SKIP ${corrected}: there is no /proc here, so the ps date is all there is to compare`);
else await leg(corrected, async () => {
  const bin = join(T, "clock-bin"), real = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim(), path = process.env["PATH"];
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), `#!/bin/sh\ncase "$*" in "-o lstart= -p "*) "${real}" "$@" | sed 's/[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/00:00:00/' ;; *) exec "${real}" "$@" ;; esac\n`);
  chmodSync(join(bin, "ps"), 0o755);
  process.env["PATH"] = `${bin}:${path}`;
  try { await stoppedServer(); } finally { process.env["PATH"] = path; }
});

await leg("S11 a Secret the team named is read through kubectl (stand-in), its value is in no output and no command line, and a stored value wins", async () => {
  const d = fresh(), env = { ...process.env, LOKI_SECRET_STANDIN_DIR: d, LOKI_SECRET_WAIT_MS: "10" } as NodeJS.ProcessEnv;
  const b64 = (v: string): string => Buffer.from(v).toString("base64");
  writeFileSync(join(d, "k-db-creds"), JSON.stringify({ data: { DB_PASSWORD: b64(VALUE), API_URL: b64(`https://example.invalid/${VALUE}-url`), "tls.crt": b64("not-an-env-name"), PATH: b64("/evil") } }));
  const dir = mkRepo(), spec = { kubernetes_secret: "db-creds", namespace: "web" };
  const names = Object.keys(stores.namedSecretValues({ name: "db-creds", namespace: "web" }, env)).sort();
  eq(names, ["API_URL", "DB_PASSWORD", "PATH", "tls.crt"], "the keys of the Secret");
  let said = "";
  try { secrets.stepSecrets(box(dir), { secrets_from: spec }, "deploy", env); } catch (e) { said = (e as Error).message; }
  yes(said.includes("holds a key named PATH") && !said.includes(VALUE) && !said.includes("/evil"), `a reserved key is refused by name, never by value: ${said}`);
  writeFileSync(join(d, "k-db-creds"), JSON.stringify({ data: { DB_PASSWORD: b64(VALUE), "tls.crt": b64("not-an-env-name") } }));
  eq(secrets.stepSecrets(box(dir), { secrets_from: spec }, "deploy", env), { DB_PASSWORD: VALUE }, "the deploy step gets the named key and not tls.crt");
  eq(secrets.stepSecrets(box(dir), { secrets_from: spec }, "migrations", env), {}, "steps default to deploy");
  eq(secrets.stepSecrets(box(dir), { secrets_from: { ...spec, steps: ["migrations"] } }, "migrations", env), { DB_PASSWORD: VALUE }, "the steps the team lists");
  eq(secrets.stepSecrets(box(dir, "production"), { secrets_from: { ...spec, steps: ["tests"] } }, "tests", env), {}, "production never gives tests a value");
  let small = "";
  writeFileSync(join(d, "k-db-creds"), JSON.stringify({ data: { DB_PASSWORD: b64(VALUE), PIN: b64("71\n") } }));
  try { secrets.stepSecrets(box(dir), { secrets_from: spec }, "deploy", env); } catch (e) { small = (e as Error).message; }
  yes(small.includes("the key PIN of the Secret db-creds is shorter than 4 characters") && !small.includes("71"), `a value too short to mask stops the step by name, it is never left out in silence: ${small}`);
  writeFileSync(join(d, "k-db-creds"), JSON.stringify({ data: { DB_PASSWORD: b64(VALUE), "tls.crt": b64("not-an-env-name") } }));
  secrets.putSecret(box(dir), { name: "DB_PASSWORD", value: `${VALUE}-mine`, steps: ["deploy"], by: "Dana", lifetime_s: null }, env);
  eq(secrets.stepSecrets(box(dir), { secrets_from: spec }, "deploy", env), { DB_PASSWORD: `${VALUE}-mine` }, "a value a person stored is on top");
  eq(secrets.stepSecrets(box(dir), null, "deploy", env), { DB_PASSWORD: `${VALUE}-mine` }, "no target: the stored values only");
  let gone = "";
  try { stores.namedSecretValues({ name: "no-such", namespace: "web" }, env); } catch (e) { gone = (e as Error).message; }
  yes(gone === "The Secret no-such is not there in web, so no value was given.", `the sentence: ${gone}`);
  let odd = "";
  try { stores.namedSecretValues({ name: "Bad Name; rm", namespace: "web" }, env); } catch (e) { odd = (e as Error).message; }
  yes(odd.includes("is not a Kubernetes Secret name"), `a name that is not one: ${odd}`);
  const { shipPartTest } = await import(join(ROOT, "loki-ts/src/ship/adapters/index.ts")), bare = await shipPartTest("secrets/kubernetes", dir, { ...env, PATH: join(d, "no-programs") });
  yes(!bare.ok && bare.note.split("kubectl").length === 2, `one thing that is missing is said once: ${bare.note}`);
  const argv = read(join(d, "argv"));
  yes(argv.includes("get secret db-creds") && !argv.includes(VALUE) && !argv.includes(b64(VALUE)), `a command line held the value: ${argv.slice(0, 300)}`);
  const cfg = mkRepoNoPolicy();
  mkdirSync(join(cfg, ".loki"), { recursive: true });
  writeFileSync(join(cfg, ".loki", "policies.json"), JSON.stringify({ production: { targets: [{ name: "web", environments: ["preview"], provider: "rehearsal", secrets_from: { ...spec, steps: ["deploy", "checks"] } }] } }));
  git(cfg, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-qm", "first");
  const { runDeployCli } = await import(src("ship/cli.ts"));
  const o = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
  let all = "";
  process.stdout.write = ((x: string) => ((all += x), true)) as typeof process.stdout.write;
  process.stderr.write = ((x: string) => ((all += x), true)) as typeof process.stderr.write;
  let code = -1;
  try {
    code = await runDeployCli(["plan", "preview", "--dir", cfg], env);
    all += "\n";
    await runDeployCli(["plan", "preview", "--json", "--dir", cfg], env);
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  eq(code, 0, `plan: ${all}`);
  yes(all.includes("keys come from the Kubernetes Secret db-creds in web, read for deploy, checks; no value is shown"), `keys_from in words: ${all}`);
  yes(!all.includes(VALUE) && !all.includes(b64(VALUE)), "the planted value is in what plan printed");
});

console.log(lines.join("\n"));
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
