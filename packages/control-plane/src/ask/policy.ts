// CP-ASK slice 6: the security policy for an Ask job. Layer 1 (tools), layer 2 (empty 0700 scratch cwd), layer 3 (one read-only tools server).
// The provider never gets a shell, a file tool or the web; its only tools are the read-only TS tools server.
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse } from "node:path";
import { isPgUrl } from "../db/migrate.ts";

/** Name of the TS tools server (packages/control-plane/src/ask/tools_server.ts); its tools surface as mcp__<name>__*. A built install has it
 *  inside dist/server.js, started with ASK_TOOLS_ARG. */
export const MCP_SERVER_NAME = "loki-ask";
export const MCP_SERVER_SCRIPT = "packages/control-plane/src/ask/tools_server.ts";
export const MCP_SERVER_BUNDLE = "server.js";
export const ASK_TOOLS_ARG = "--ask-tools";

/** server.js is a common name: a bundle counts only when it has the Ask entry, so an older or foreign one is never run. */
function holdsAskEntry(file: string): boolean {
  try {
    const text = readFileSync(file, "utf8");
    return text.includes(ASK_TOOLS_ARG) && text.includes(`"${MCP_SERVER_NAME}"`);
  } catch {
    return false;
  }
}

/** Find the tools server: the folder the bundle runs from, then each parent's dist. A bundle (deps inlined) wins over the TypeScript source of a dev checkout. */
export function resolveToolsServer(startDir: string): string | null {
  const dirs: string[] = [];
  for (let d = startDir; ; d = dirname(d)) { dirs.push(d); if (d === parse(d).root) break; }
  const bundles = [join(startDir, MCP_SERVER_BUNDLE), ...dirs.flatMap((d) => [join(d, "dist", MCP_SERVER_BUNDLE), join(d, "packages/control-plane/dist", MCP_SERVER_BUNDLE)])];
  const sources = dirs.flatMap((d) => [join(d, "src/ask/tools_server.ts"), join(d, MCP_SERVER_SCRIPT)]);
  return bundles.find(holdsAskEntry) ?? sources.find((f) => existsSync(f)) ?? null;
}

export const ALLOWED_TOOLS = `mcp__${MCP_SERVER_NAME}__*`;

// Deny wins over allow in claude. Includes the loki-ts review denylist tokens (mutation forms) and every built-in that can touch files, a shell, the web or sub-agents.
// Mirror of REVIEW_GUARD_DENYLIST (loki-ts/src/providers/claude_flags.ts). The control-plane package ships alone (its Docker image has no loki-ts), so it cannot import it;
// test/server/ask_policy.test.ts fails and names every missing token when the two drift (FC-CP-DENYLIST-DRIFT).
export const DENIED_TOOLS = [
  "Edit", "Write", "NotebookEdit", "Bash(git commit:*)", "Bash(git reset:*)", "Bash(git push:*)", "Bash(git checkout:*)", "Bash(git clean:*)", "Bash(git rm:*)", "Bash(git stash:*)", "Bash(git -C:*)",
  "Bash(git --git-dir:*)", "Bash(git -c:*)", "Bash(git --exec-path:*)", "Bash(git diff --output:*)", "Bash(git diff --output=:*)", "Bash(git diff --ext-diff:*)", "Bash(git diff --no-index:*)",
  "Bash(git log --output:*)", "Bash(git log --output=:*)", "Bash(git log --ext-diff:*)", "Bash(git show --output:*)", "Bash(git show --output=:*)", "Bash(git show --ext-diff:*)",
  "Bash(git blame --output:*)", "Bash(git blame --output=:*)", "Bash(rg --pre:*)", "Bash(rg --pre=:*)", "Bash(rg --pre-glob:*)", "Bash(rg --pre-glob=:*)", "Bash(rg --hostname-bin:*)",
  "Bash(rg --hostname-bin=:*)", "Bash(find -delete:*)", "Bash(find -exec:*)", "Bash(find -execdir:*)", "Bash(find -ok:*)", "Bash(find -fprint:*)", "Bash(find -fprintf:*)", "Bash(find -fls:*)",
  "Bash(git * --output*)", "Bash(git * --ext-diff*)", "Bash(git * --no-index*)", "Bash(rg * --pre*)", "Bash(rg * --hostname-bin*)", "Bash(rg --pre*)", "Bash(rg --hostname-bin*)",
  "Bash(find * -delete*)", "Bash(find * -exec*)", "Bash(find * -execdir*)", "Bash(find * -fprint*)", "Bash(find * -fls*)", "Bash(find * -ok*)",
  "Bash", "WebFetch", "WebSearch", "Task", "Read", "Grep", "Glob",
].join(",");

/** The mcp.json for one job (0600, removed with the job). The tools server reads the store directly (read-only), so no CP URL or token exists in the job. A
 *  database server's address is in this file's env block and nowhere else: not in the prompt, the arguments or the provider's environment. */
export function buildMcpConfig(serverScript: string, dbPath: string): Record<string, unknown> {
  const env: Record<string, string> = isPgUrl(dbPath) ? { LOKI_CONTROL_DB_URL: dbPath } : { LOKI_CONTROL_DB: dbPath };
  const args = basename(serverScript) === MCP_SERVER_BUNDLE ? [serverScript, ASK_TOOLS_ARG] : [serverScript];
  return { mcpServers: { [MCP_SERVER_NAME]: { command: Bun.which("bun") ? "bun" : process.execPath, args, env } } };
}

const PREFIX = "loki-ask.";
const MARKER = ".loki-ask-owned";

/** Empty 0700 scratch dir (the provider cwd), never inside a repo. */
export function createJobDir(): string {
  const root = realpathSync(tmpdir());
  for (let d = root; ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) throw new Error(`temp root is inside a repo: ${d}`);
    if (d === dirname(d)) break;
  }
  const dir = mkdtempSync(join(root, PREFIX));
  chmodSync(dir, 0o700);
  writeFileSync(join(dir, MARKER), dir, { mode: 0o600 });
  return dir;
}

/** Remove only a validated scratch dir: marker present and matching, right prefix, owned by this user, mode 0700, a direct child of the temp root. */
export function removeJobDir(dir: string): void {
  const root = realpathSync(tmpdir());
  const refuse = (why: string): never => { throw new Error(`refusing to remove ${dir}: ${why}`); };
  if (dirname(dir) !== root || !dir.slice(root.length + 1).startsWith(PREFIX)) refuse("not a scratch dir name");
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) refuse("not a plain directory");
  if (st.uid !== process.getuid!()) refuse("not owned by this user");
  if ((st.mode & 0o777) !== 0o700) refuse("mode is not 0700");
  const marker = join(dir, MARKER);
  if (!existsSync(marker) || readFileSync(marker, "utf8") !== dir) refuse("marker missing or wrong");
  if (!statSync(marker).isFile()) refuse("marker is not a file");
  rmSync(dir, { recursive: true, force: true });
}
