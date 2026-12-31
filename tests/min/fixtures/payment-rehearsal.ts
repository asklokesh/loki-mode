import "./home-guard.ts";
// Our own rehearsal of `loki deploy payments` with a payment service and a shipment service as separate processes, each with
// its own ledger database and its own Ed25519 key, synthetic orders, and the CLI run as a person runs it. New file: ship.ts and
// ship-program.ts sign both reports inside the test process and no file runs the two services apart.
// Run: bash tests/min/delivery.sh --payments. LOKI_REHEARSAL_TRIALS (default 10) and LOKI_REHEARSAL_ORDERS (default 64).
// PostgreSQL is a private loopback cluster from the local install, started and removed here.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
type Row = { id: string; event_id: string; currency: string; amount_minor: number };
const outcome = (r: Row): string => sha(JSON.stringify([r.event_id, r.currency, r.amount_minor]));

// ---- one service: its ledger, its key, its signed batch ----

async function ledgerOf(where: string) {
  if (where.startsWith("postgres:")) {
    const { SQL } = await import("bun");
    const db = new SQL(where);
    return { run: async (q: string, v: unknown[] = []) => (await db.unsafe(q.replace(/\?(\d+)/g, "$$$1"), v)) as Record<string, unknown>[] };
  }
  const { Database } = await import("bun:sqlite");
  const db = new Database(where);
  return { run: async (q: string, v: unknown[] = []) => db.query(q).all(...(v as never[])) as Record<string, unknown>[] };
}

async function serve(role: "sender" | "receiver", where: string): Promise<void> {
  const db = await ledgerOf(where);
  await db.run("CREATE TABLE IF NOT EXISTS effects (seq integer PRIMARY KEY, id text, event_id text, currency text, amount_minor integer)");
  const pair = generateKeyPairSync("ed25519");
  const rows = async (): Promise<Row[]> => (await db.run("SELECT id, event_id, currency, amount_minor FROM effects ORDER BY seq"))
    .map(r => ({ id: String(r.id), event_id: String(r.event_id), currency: String(r.currency), amount_minor: Number(r.amount_minor) }));
  const insert = async (seq: number, r: Row) =>
    db.run("INSERT INTO effects (seq, id, event_id, currency, amount_minor) VALUES (?1, ?2, ?3, ?4, ?5)", [seq, r.id, r.event_id, r.currency, r.amount_minor]);
  const amount = async (id: string, value: number) => db.run("UPDATE effects SET amount_minor = ?1 WHERE id = ?2", [value, id]);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const path = new URL(req.url).pathname;
    const body = await req.json() as Record<string, unknown>;
    if (path === "/load") {
      await db.run("DELETE FROM effects");
      for (const [i, r] of (body.rows as Row[]).entries()) await insert(i, r);
    } else if (path === "/fault") {
      const all = await rows(), a = all.find(r => r.id === body.a)!, b = all.find(r => r.id === body.b);
      if (body.kind === "swap") { await amount(a.id, b!.amount_minor); await amount(b!.id, a.amount_minor); }
      // A payment batch lists the same order twice; a shipment ledger records a second shipment of it.
      else if (body.kind === "duplicate") await insert(all.length, role === "sender" ? a : { ...a, event_id: sha("again" + a.event_id) });
      else await db.run("DELETE FROM effects WHERE id = ?1", [a.id]);
    } else if (path === "/total") {
      return Response.json({ total: (await rows()).reduce((n, r) => n + r.amount_minor, 0) });
    } else if (path === "/resign") {
      // What someone holding this service's key could write over the other service's batch: same bytes, this key.
      const file = String(body.file), v = JSON.parse(readFileSync(file, "utf8")) as { role: string; boundary_sha256: string; generation: number; observed_at: string; complete: boolean; operations: (Row & { status?: string })[] };
      const signed = ["loki-payments-v3", v.role, v.boundary_sha256, v.generation, v.observed_at, v.complete, v.operations.map(r => [r.id, r.status ?? null, outcome(r)])];
      writeFileSync(file, JSON.stringify({ ...v, signature: sign(null, Buffer.from(JSON.stringify(signed)), pair.privateKey as KeyObject).toString("hex") }));
    } else if (path === "/report") {
      const list = await rows(), complete = body.complete !== false;
      const observed_at = new Date(Date.now() - Number(body.age_ms ?? 0)).toISOString();
      const operations = list.map(r => role === "sender" ? r : { ...r, status: "settled" });
      const signed = ["loki-payments-v3", role, body.boundary, body.generation, observed_at, complete,
        list.map(r => [r.id, role === "sender" ? null : "settled", outcome(r)])];
      const signature = sign(null, Buffer.from(JSON.stringify(signed)), pair.privateKey as KeyObject).toString("hex");
      const file = String(body.file);
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file + ".next", JSON.stringify({ version: 3, role, boundary_sha256: body.boundary, generation: body.generation,
        observed_at, complete, operations, signature }), { mode: 0o600 });
      renameSync(file + ".next", file);
    } else return new Response("unknown", { status: 404 });
    return Response.json({});
  } });
  const key = Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  console.log(JSON.stringify({ port: server.port, public_key: key }));
}

if (process.argv[2] === "--serve") await serve(process.argv[3] as "sender" | "receiver", process.argv[4]!);
else await rehearse(process.argv[2]!, process.argv[3]!);

// ---- the rehearsal ----

async function rehearse(ROOT: string, T: string): Promise<void> {
  const HOME = process.env["HOME"]!;
  if (!HOME.startsWith(T)) throw new Error(`HOME ${HOME} is not under ${T}`);
  process.env["LOKI_JUDGE"] = "off";
  const TRIALS = Number(process.env["LOKI_REHEARSAL_TRIALS"] || 10), ORDERS = Number(process.env["LOKI_REHEARSAL_ORDERS"] || 64);
  if (!(TRIALS >= 1) || !(ORDERS >= 4 && ORDERS <= 256)) throw new Error("use at least 1 trial and 4 to 256 orders");
  const MAX_AGE_S = 30;
  const src = (p: string) => join(ROOT, "loki-ts/src", p);
  const envs = await import(src("ship/environments.ts"));
  const ledger = await import(src("ship/ledger.ts"));
  const journeys = await import(src("ship/journeys.ts"));
  const { productionPolicy } = await import(src("ship/targets.ts"));
  const { intakeExpectation } = await import(src("ship/program_deploy.ts"));

  const children: ChildProcess[] = [];
  const asRoot = process.getuid!() === 0;
  let pgDir = "", pgStarted = false;
  const pgBin = spawnSync("bash", ["-c", `. "$1/tests/min/lib.sh" --postgres-resolver-only; _min_postgres_bin`, "_", ROOT], { encoding: "utf8" }).stdout.trim();
  // initdb refuses the superuser, so root runs the cluster as the postgres account.
  const pg = (args: string[]) => spawnSync(asRoot ? "runuser" : join(pgBin, args[0]!), asRoot ? ["-u", "postgres", "--", join(pgBin, args[0]!), ...args.slice(1)] : args.slice(1),
    { encoding: "utf8", cwd: "/", stdio: ["ignore", "ignore", "pipe"] });
  const table: string[][] = [];
  let failures = 0, removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    for (const c of children) c.kill();
    const stopped = !pgStarted || pg(["pg_ctl", "-D", join(pgDir, "data"), "-m", "immediate", "-w", "stop"]).status === 0;
    if (!stopped) { failures++; console.log(`FAIL cleanup: the database cluster on ${pgDir} did not stop`); }
    if (!pgDir) return;
    if (asRoot) spawnSync("runuser", ["-u", "postgres", "--", "find", pgDir, "-mindepth", "1", "-delete"], { cwd: "/" });
    try { if (asRoot) rmdirSync(pgDir); else rmSync(pgDir, { recursive: true, force: true }); } catch { /* Reported below. */ }
    if (existsSync(pgDir)) { failures++; console.log(`FAIL cleanup: ${pgDir} is still there`); }
    else if (stopped) console.log("PASS the database cluster is stopped and removed, and the services were told to stop");
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => { cleanup(); process.exit(130); });
  try {
    if (!pgBin) throw new Error("PostgreSQL server programs (initdb, pg_ctl) are not installed");
    pgDir = mkdtempSync(join(tmpdir(), "loki-pay-pg-"));
    if (asRoot) spawnSync("chown", ["postgres", pgDir]);
    const port = 20000 + randomBytes(2).readUInt16BE(0) % 20000;
    const init = pg(["initdb", "-D", join(pgDir, "data"), "-U", "rehearsal", "--auth=trust", "--no-locale", "-E", "UTF8"]);
    if (init.status !== 0) throw new Error("initdb failed: " + init.stderr);
    const start = pg(["pg_ctl", "-D", join(pgDir, "data"), "-w", "-l", join(pgDir, "log"), "-o", `-p ${port} -c listen_addresses=127.0.0.1 -k ${pgDir}`, "start"]);
    if (start.status !== 0) throw new Error("pg_ctl start failed: " + start.stderr);
    pgStarted = true;
    const { SQL } = await import("bun");
    const admin = new SQL(`postgres://rehearsal@127.0.0.1:${port}/postgres`);
    await admin.unsafe("CREATE DATABASE payments");
    await admin.unsafe("CREATE DATABASE shipments");
    await admin.end();

    const startService = async (role: string, where: string) => {
      const child = spawn(process.execPath, ["--no-install", "--no-env-file", import.meta.path, "--serve", role, where], { stdio: ["ignore", "pipe", "inherit"] });
      children.push(child);
      const ready = await new Promise<{ port: number; public_key: string }>((ok, no) => {
        let text = "";
        child.stdout!.on("data", (d) => { text += d; if (text.includes("\n")) ok(JSON.parse(text)); });
        child.on("exit", (code) => no(new Error(`${role} service exited ${code}`)));
      });
      const post = async (path: string, body: unknown = {}) => {
        const r = await fetch(`http://127.0.0.1:${ready.port}${path}`, { method: "POST", body: JSON.stringify(body) });
        if (!r.ok) throw new Error(`${role} ${path} answered ${r.status}`);
        return await r.json() as Record<string, number>;
      };
      return { public_key: ready.public_key, post };
    };

    for (const backend of ["SQLite", "Postgres"]) {
      const where = (name: string) => backend === "SQLite" ? join(T, name + ".db") : `postgres://rehearsal@127.0.0.1:${port}/${name}`;
      const payment = await startService("sender", where("payments")), shipment = await startService("receiver", where("shipments"));

      // Two hosted installations of one repository, each monitored under its service's public key.
      const dir = join(T, "repo-" + backend), url = "http://127.0.0.1:9";
      mkdirSync(join(dir, ".loki", "journeys"), { recursive: true });
      const git = (...a: string[]) => {
        const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
        if (r.status !== 0) throw new Error(`git ${a[0]}: ${r.stderr}`);
        return r.stdout.trim();
      };
      git("init", "-q");
      writeFileSync(join(dir, "app.js"), "// app\n");
      git("add", "app.js"); git("commit", "-qm", "first"); git("remote", "add", "origin", `https://github.com/acme/rehearsal-${backend.toLowerCase()}.git`);
      const targets = [["payments", payment], ["shipments", shipment]].map(([name, s]) => ({ name: name as string,
        environments: ["preview", "staging", "production"], provider: "pipeline", url: { preview: url, staging: url, production: url }, health_path: "/health",
        pipeline: { workflow: "deploy.yml", repo: "acme/" + name, watch_s: 1, poll_s: 1 },
        journey_monitor: { version: 1, public_key: (s as typeof payment).public_key, auto_rollback: false, max_age_s: MAX_AGE_S } }));
      writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ scope: { team: "billing" }, production: { targets } }));
      const check = ".loki/journeys/total.mjs", path = "/payment";
      writeFileSync(join(dir, check), `const r = await fetch(process.env.APP_URL + "${path}"); process.exit(r.ok && await r.text() === "page" ? 0 : 1);`);
      writeFileSync(join(dir, journeys.JOURNEYS_FILE), JSON.stringify({ v: 1, journeys: [{ id: "total", words: "The customer can read the order total",
        expected: "the order total", wrong: [], kind: "http", routes: ["GET " + path], check, sha256: "",
        coverage: { files: [check], path, input: "order", cases: [{ value: "charged", status: 200, body: "302" }, { value: "empty", status: 200, body: "0" }] } }] }));
      const confirmed = await journeys.confirmJourney(dir, "total", "Dana");
      if (!confirmed.ok) throw new Error(confirmed.say);
      const recordDir = ledger.shipRecordDir(dir);
      for (const t of productionPolicy(dir).targets) ledger.appendShip(recordDir, { id: ledger.newShipId(new Date()), kind: "deploy",
        at: new Date(Date.now() - 120_000).toISOString(), target: t.name, environment: "preview", commit: git("rev-parse", "HEAD"), by: "Dana",
        data: { end: "accepted", rehearsal: false, provider: "pipeline", target_sha256: envs.yesTo(t).setup, now: { commit: git("rev-parse", "HEAD"), state: "live", healthy: true, url } } });

      // The approved intake: distinct amounts, so any swap changes two orders.
      const orders: Row[] = Array.from({ length: ORDERS }, (_, i) => ({ id: sha(`${backend} order ${i}`), event_id: sha(`${backend} event ${i}`), currency: "USD", amount_minor: 1000 + i * 37 }));
      const total = orders.reduce((n, r) => n + r.amount_minor, 0);
      const intake = join(T, `intake-${backend}.json`);
      writeFileSync(intake, JSON.stringify({ version: 2, role: "intake", complete: true, operations: orders.map(r => ({ id: r.id, outcome_sha256: outcome(r) })) }), { mode: 0o600 });
      const approved = intakeExpectation(intake)!.expected_outcomes_sha256!;

      const cli = (...args: string[]) => {
        const r = spawnSync(process.execPath, ["--no-install", "--no-env-file", src("cli.ts"), "deploy", "payments", intake, "--sender", "payments",
          "--receiver", "shipments", "--environment", "preview", "--dir", dir, "--expected-outcomes-sha256", approved, "--json", ...args],
          { encoding: "utf8", env: { HOME, PATH: process.env["PATH"], LOKI_TELEMETRY_DISABLED: "true", LOKI_NO_UPDATE_CHECK: "1", CI: "true" } });
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(r.stdout); } catch { /* A refusal before an answer: the exit code and stderr carry it. */ }
        return { code: r.status, data, text: r.stdout + r.stderr };
      };
      const plan = cli("--plan");
      if (plan.code !== 0) throw new Error("plan refused: " + plan.text);
      const request = plan.data.request as { boundary_sha256: string; sender_file: string; receiver_file: string };
      const files = { sender: join(HOME, request.sender_file), receiver: join(HOME, request.receiver_file) };
      const read = () => cli("--sha256", request.boundary_sha256);
      let generation = 0;
      type Ask = { complete?: boolean; age_ms?: number };
      const report = async (which: "sender" | "receiver", gen: number, ask: Ask = {}, file = files[which]) =>
        (which === "sender" ? payment : shipment).post("/report", { boundary: request.boundary_sha256, generation: gen, file, ...ask });
      const both = async (s: Ask = {}, r: Ask = {}) => { generation++; await report("sender", generation, s); await report("receiver", generation, r); };
      const reload = async () => { await payment.post("/load", { rows: orders }); await shipment.post("/load", { rows: orders }); };
      const pick = () => {
        const i = randomBytes(4).readUInt32BE(0) % ORDERS;
        return [orders[i]!, orders[(i + 1 + randomBytes(4).readUInt32BE(0) % (ORDERS - 1)) % ORDERS]!] as const;
      };
      const short = (...r: Row[]) => r.map(x => x.id.slice(0, 12)).sort();
      const names = (d: Record<string, unknown>) => [...((d.differing_orders ?? d.outstanding_orders ?? []) as string[])].sort();

      const row = async (name: string, trials: number, f: () => Promise<{ passed: boolean; want: boolean; missing?: string; shown?: string }>) => {
        let right = 0, shown = "-";
        const wrong: string[] = [];
        for (let i = 0; i < trials; i++) {
          await reload();
          try {
            const got = await f();
            if (got.shown) shown = got.shown;
            if (got.passed === got.want && !got.missing) right++;
            else wrong.push(got.missing ?? (got.passed ? "passed" : "did not pass"));
          } catch (e) { wrong.push((e as Error).message.split("\n")[0]!.slice(0, 200)); }
        }
        failures += wrong.length;
        table.push([name, backend, `${right}/${trials}`, shown]);
        if (wrong.length) console.log(`FAIL ${backend} ${name}: ${wrong.length} of ${trials}, first: ${wrong[0]}`);
        else console.log(`PASS ${backend} ${name}: ${right} of ${trials}`);
      };
      // Every refusal must come after a clean reading on this boundary, or a broken setup would look like a refusal.
      const clean = async () => {
        await both();
        const r = read();
        if (r.code !== 0 || (r.data.totals as { settled: number })?.settled !== ORDERS) throw new Error("the clean batch did not pass: " + r.text.slice(0, 300));
      };
      const refused = (r: ReturnType<typeof read>, shown?: string) => ({ passed: r.code === 0, want: false, shown,
        ...(r.code !== 0 && r.code !== 1 ? { missing: `exit ${r.code}: ${r.text.slice(0, 200)}` } : {}) });

      await row("clean batch passes", TRIALS, async () => { await both(); const r = read(); return { passed: r.code === 0, want: true, shown: `${(r.data.totals as { settled?: number })?.settled ?? 0}/${ORDERS} settled` }; });
      await row("same files read again", TRIALS, async () => {
        await clean();
        const lines = ledger.readShipJournal(recordDir).lines.length, r = read();
        return { passed: r.code === 0, want: true, shown: "no new record", ...(ledger.readShipJournal(recordDir).lines.length !== lines ? { missing: "a second record" } : {}) };
      });
      for (const [name, sides] of [["swap in payment batch", ["sender"]], ["swap in shipment batch", ["receiver"]], ["swap in both batches", ["sender", "receiver"]]] as const) {
        await row(name, TRIALS, async () => {
          await clean();
          const [a, b] = pick();
          for (const s of sides) {
            const service = s === "sender" ? payment : shipment;
            await service.post("/fault", { kind: "swap", a: a.id, b: b.id });
            if ((await service.post("/total")).total !== total) throw new Error("the swap moved the batch total");
          }
          await both();
          const r = read(), named = names(r.data), want = short(a, b);
          return { ...refused(r, `${named.length} of 2 named`), ...(JSON.stringify(named) !== JSON.stringify(want) ? { missing: `named ${JSON.stringify(named)}, want ${JSON.stringify(want)}` } : {}) };
        });
      }
      // A payment batch with a repeated or missing order, or an incomplete batch, is not admitted or names the order.
      const unread = (r: ReturnType<typeof read>) => ({ ...refused(r, "not admitted"),
        ...(r.data.totals || !r.text.includes("complete signed reports") ? { missing: `read as a batch: ${r.text.slice(0, 200)}` } : {}) });
      const onlyOrder = (r: ReturnType<typeof read>, id: Row, count?: "duplicate" | "unknown") => ({ ...refused(r, "1 of 1 named"),
        ...(JSON.stringify(names(r.data)) !== JSON.stringify(short(id)) || (count && (r.data.totals as Record<string, number> | undefined)?.[count] !== 1)
          ? { missing: `named ${JSON.stringify(names(r.data))}, ${JSON.stringify(r.data.totals)}` } : {}) });
      for (const [name, service, kind, judge] of [["duplicate in payment batch", payment, "duplicate", unread],
        ["duplicate shipment", shipment, "duplicate", (r: ReturnType<typeof read>, a: Row) => onlyOrder(r, a, "duplicate")],
        ["partial payment batch", payment, "partial", (r: ReturnType<typeof read>, a: Row) => onlyOrder(r, a)],
        ["partial shipment batch", shipment, "partial", (r: ReturnType<typeof read>, a: Row) => onlyOrder(r, a, "unknown")]] as const) {
        await row(name, TRIALS, async () => {
          await clean();
          const [a] = pick();
          await service.post("/fault", { kind, a: a.id });
          await both();
          return judge(read(), a);
        });
      }
      for (const which of ["sender", "receiver"] as const) {
        await row(`${which === "sender" ? "payment" : "shipment"} batch marked incomplete`, TRIALS, async () => {
          await clean();
          await both(which === "sender" ? { complete: false } : {}, which === "receiver" ? { complete: false } : {});
          return unread(read());
        });
      }
      await row("shipment batch from last round", TRIALS, async () => {
        await clean();
        await report("sender", ++generation);
        return refused(read(), "not passed");
      });
      await row("older pair after shipment swap", TRIALS, async () => {
        await clean();
        const kept = [readFileSync(files.sender), readFileSync(files.receiver)];
        const [a, b] = pick();
        await shipment.post("/fault", { kind: "swap", a: a.id, b: b.id });
        await both();
        if (read().code !== 1) throw new Error("the newer mismatch passed");
        writeFileSync(files.sender, kept[0]!); writeFileSync(files.receiver, kept[1]!);
        return refused(read(), "not passed");
      });
      await row("backdated past max age", TRIALS, async () => {
        await clean();
        const age = { age_ms: (MAX_AGE_S + 1) * 1000 };
        await both(age, age);
        return refused(read(), "not passed");
      });
      await row(`left ${MAX_AGE_S + 1}s, limit ${MAX_AGE_S}s`, 1, async () => {
        await clean();
        await Bun.sleep((MAX_AGE_S + 1) * 1000);
        return refused(read(), "not passed");
      });
      await row("shipment signed with payment key", TRIALS, async () => {
        await clean();
        await both();
        await payment.post("/resign", { file: files.receiver });
        return refused(read(), "not passed");
      });
    }
  } catch (e) {
    failures++;
    console.log(`FAIL rehearsal setup: ${(e as Error).message.split("\n").slice(0, 4).join(" / ")}`);
  } finally {
    cleanup();
  }
  console.log(`\nOur own rehearsal on synthetic data, not a customer's. ${ORDERS} orders a batch.`);
  const head = ["case", "ledgers", "as required", "seen"];
  const width = head.map((h, i) => Math.max(h.length, ...table.map(r => r[i]!.length)));
  for (const r of [head, ...table]) console.log(r.map((c, i) => c.padEnd(width[i]!)).join("  "));
  process.exit(failures ? 1 : 0);
}
