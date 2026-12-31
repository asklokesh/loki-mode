import "./home-guard.ts";
// One first step after install, said the same everywhere: the doctor's last line inside and outside a repository, `loki` alone in a folder
// that is no repository, and the line npm prints after an install. Real commands in throwaway folders with a stand-in claude; no model, no network.
// Prints ok/bad lines, exits 1 on any bad.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "../../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "first-words-")));
let bad = 0;
const check = (name: string, ok: boolean, got: string): void => { console.log(`${ok ? "ok" : "bad"} ${name}${ok ? "" : `: ${got}`}`); if (!ok) bad++; };

const bin = join(root, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "claude"), `#!/bin/sh\ncase "$*" in\n*"auth status"*) echo '{"loggedIn":true}' ;;\n*) echo '2.1.0 (Claude Code)' ;;\nesac\n`);
chmodSync(join(bin, "claude"), 0o755);

/** A new machine each time: its own HOME, so every call is a first run. CI is left out on purpose. */
const machine = (): Record<string, string> => {
  const HOME = mkdtempSync(join(root, "home-"));
  return { HOME, PATH: `${bin}:${process.env["PATH"] ?? ""}`, TERM: "dumb", LOKI_TELEMETRY_DISABLED: "true", LOKI_NO_UPDATE_CHECK: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: root };
};
const folder = (name: string, o: { repo?: boolean; file?: boolean }): string => {
  const d = join(root, name);
  mkdirSync(d);
  if (o.file) writeFileSync(join(d, "notes.txt"), "x\n");
  if (o.repo) spawnSync("git", ["init", "-q"], { cwd: d, env: machine() });
  return d;
};

const SAY = 'Say what you want: loki "<what you want done>"';
const HUB = "Open the Hub: loki dashboard";
const inside = folder("repo", { repo: true, file: true }), outside = folder("plain", { file: true }), empty = folder("empty", {});

try {
  const doctorLast = (cwd: string): { rc: number | null; line: string } => {
    const r = spawnSync(process.execPath, [join(repoRoot, "loki-ts/src/cli.ts"), "doctor"], { cwd, env: machine(), encoding: "utf8" });
    return { rc: r.status, line: r.stdout.trimEnd().split("\n").at(-1) ?? "" };
  };
  for (const [name, cwd, next] of [["in a repository with no remote", inside, SAY], ["outside a repository", outside, HUB]] as const) {
    const r = doctorLast(cwd);
    check(`doctor ${name}: the required checks pass and the last line ends with "${next}"`, r.rc === 0 && r.line.startsWith("First run: ") && r.line.endsWith(next), `rc=${r.rc} ${r.line}`);
  }

  const screen = (cwd: string): string => spawnSync(process.execPath, ["-e", "const n = await import(process.argv[1]); process.stdout.write(await n.nowScreen(process.cwd(), null));", join(repoRoot, "loki-ts/src/front/now.ts")], { cwd, env: machine(), encoding: "utf8" }).stdout;
  const plain = screen(outside);
  check("loki alone in a folder that is no repository and not empty says so and offers a repository, git init or the Hub", plain === "This folder is not a git repository. Go to one, or run git init here, or open the Hub:\n\nNext: loki dashboard\n", JSON.stringify(plain));
  for (const [name, cwd] of [["in a repository", inside], ["in an empty folder", empty]] as const) {
    const got = screen(cwd);
    check(`loki alone ${name} still asks what you want`, got.includes('Next: loki "<what you want done>"') && !got.includes("not a git repository"), JSON.stringify(got));
  }

  const tty = join(root, "tty.cjs");
  writeFileSync(tty, 'Object.defineProperty(process.stdout, "isTTY", { value: true });\n');
  const install = (terminal: boolean, ci: boolean): string =>
    spawnSync("node", [...(terminal ? ["-r", tty] : []), join(repoRoot, "bin/loki-postinstall.js")], { env: { ...machine(), LOKI_NO_COMPLETIONS: "1", ...(ci ? { CI: "true" } : {}) }, encoding: "utf8" }).stdout;
  const said = install(true, false);
  check("after an install at a terminal the one step is named", said === 'Loki is installed. In a project folder: loki "<what you want done>"\n', JSON.stringify(said));
  check("a piped install and CI print nothing", install(false, false) === "" && install(true, true) === "", "something was printed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
