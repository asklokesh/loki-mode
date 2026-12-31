import "./home-guard.ts";
// A private PostgreSQL on a loopback port for one leg, stopped when the leg ends or is interrupted. Needs initdb, pg_ctl and postgres on PATH and a user
// that is not root. New file: ship-adapters.ts and ship-program.ts both start one, and a driver cannot import another driver.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const missingPostgres = (): string[] => ["initdb", "pg_ctl", "postgres"].filter(name => !Bun.which(name));

export async function withPostgres(T: string, f: (url: string, password: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(T, "postgres-")), data = join(dir, "data"), pwfile = join(dir, "pw");
  const host = "127.0.0.1", password = randomBytes(24).toString("hex");
  const local = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    local.once("error", reject);
    local.listen(0, host, () => {
      const address = local.address();
      local.close(error => error ? reject(error) : typeof address === "object" && address ? resolve(address.port) : reject(Error("no loopback port")));
    });
  });
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, TMPDIR: dir, LC_ALL: "C" };
  const run = (argv: string[]) => Bun.spawnSync(argv, { cwd: dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 35_000 });
  writeFileSync(pwfile, password + "\n", { flag: "wx", mode: 0o600 });
  const stop = () => !existsSync(join(data, "postmaster.pid")) ||
    run(["pg_ctl", "-D", data, "-m", "immediate", "-w", "-t", "20", "stop"]).exitCode === 0;
  const interrupt = () => { stop(); process.exit(130); };
  const terminate = () => { stop(); process.exit(143); };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    const init = run(["initdb", "-D", data, "--no-locale", "-E", "UTF8", "-U", "drill",
      "--auth-host=scram-sha-256", "--auth-local=trust", "--pwfile", pwfile]);
    if (init.exitCode !== 0) throw new Error("private initdb failed");
  } finally { unlinkSync(pwfile); }
  try {
    const started = run(["pg_ctl", "-D", data, "-l", join(dir, "postgres.log"), "-w", "-t", "20",
      "-o", `-h ${host} -p ${port} -c unix_socket_directories=''`, "start"]);
    if (started.exitCode !== 0) throw new Error("private PostgreSQL did not become ready");
    await f(`postgres://drill:${password}@${host}:${port}/postgres`, password);
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    if (!stop()) throw new Error("private PostgreSQL did not stop");
  }
}
