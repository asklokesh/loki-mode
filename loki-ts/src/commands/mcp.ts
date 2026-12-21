// `loki mcp`: serve Loki's tools to an MCP client, and register that server in a client's config.
//   loki mcp [--transport stdio|http] [--port N] [--read-only]     the 43-tool server (src/mcp/server.ts)
//   loki mcp lsp [--transport stdio|http] [--port N]               the language-server proxy (src/mcp/lsp_server.ts)
//   loki mcp install --client claude|cursor|vscode|windsurf [--project|--global] [--print]
// stdout is the protocol on stdio: every message to a person goes to stderr.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const HELP = `Loki Mode -- launch the MCP (Model Context Protocol) server

Usage: loki mcp [--transport stdio|http] [--port N] [--read-only] [--help]
       loki mcp lsp [--transport stdio|http] [--port N]
       loki mcp install --client claude|cursor|vscode|windsurf [--project|--global] [--print]

Starts the Loki Mode MCP server so MCP-aware clients (Claude Code, IDEs) can call
Loki's tools: memory, task queue, project state, runs and receipts, code search and
graph query, Magic Modules and the Control Plane data. There is nothing to install
besides loki itself.

Options:
  --transport stdio|http  Transport to use (default: stdio). The http transport binds
                          127.0.0.1 (loopback only) and serves /mcp.
  --port N                Port for http transport (default: 8421; 8422 for lsp).
  --read-only             Offer only the read tools; the server writes nothing of its own.
  --help, -h              Show this help and exit.

Subcommands:
  lsp                     A second server for language-server grounding: symbol lookup,
                          references, definitions and diagnostics, through the language
                          servers already on PATH (typescript-language-server,
                          pyright-langserver or pylsp, gopls, rust-analyzer, jdtls).
                          One-shot modes: --write-diagnostics [--root R] writes
                          .loki/quality/lsp-diagnostics.json for the changed files;
                          --check-symbols [--root R] reads names on stdin and prints
                          {"available", "results"} (true, false, or null with no server).
  install                 Add the loki-mode server to an MCP client's config.

Environment:
  LOKI_MCP_AUTH_TOKEN=<tok>      Only affects --transport http. When set, every request must
                                 send 'Authorization: Bearer <tok>' or it is rejected 401.
                                 When unset, the http server is loopback-only and unauthenticated.
  LOKI_MCP_MAX_RESULT_BYTES=<n>  Cut a tool result to this many bytes (default 24000, at least 1000).
`;
const INSTALL_HELP = `Usage: loki mcp install --client claude|cursor|vscode|windsurf [--project|--global] [--print]

Adds the loki-mode MCP server (npx -y loki-mode mcp) to a client's config.

  claude    runs \`claude mcp add loki-mode -- npx -y loki-mode mcp\` when the
            claude CLI is on PATH, otherwise prints that command.
  cursor    .cursor/mcp.json (--project, default) or ~/.cursor/mcp.json (--global)
  vscode    .vscode/mcp.json (project only), under the "servers" key
  windsurf  ~/.codeium/windsurf/mcp_config.json (global only)

Options:
  --project   Write to the current project (claude: --scope project).
  --global    Write to the user config (claude: --scope user).
  --print     Print what would be written to stdout; write nothing.

Existing files are merged (other servers and keys are kept), backed up to
<file>.bak before a change, and left untouched if they are not valid JSON.
`;
const out = (s: string): void => { process.stdout.write(s); };
const err = (s: string): void => { process.stderr.write(s); };

function entryFor(type: string | null): Record<string, unknown> {
  const e: Record<string, unknown> = { command: "npx", args: ["-y", "loki-mode", "mcp"] };
  return type ? { type, ...e } : e;
}

/** Merge the loki-mode entry into `file` under `top`. 0 ok (changed or already current), 3 for JSON this command will not touch. */
export function jsonMerge(file: string, top: string, type: string | null): number {
  const entry = entryFor(type);
  const exists = existsSync(file);
  let data: Record<string, unknown> = {};
  if (exists) {
    try {
      const raw = readFileSync(file, "utf8");
      data = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    }
    catch (e) {
      err(`Refusing to modify ${file}: not valid JSON (${(e as Error).message})\n`);
      return 3;
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || (data[top] !== undefined && (typeof data[top] !== "object" || data[top] === null || Array.isArray(data[top])))) {
      err(`Refusing to modify ${file}: unexpected structure (need an object with an object '${top}')\n`);
      return 3;
    }
  }
  const servers = (data[top] ??= {}) as Record<string, unknown>;
  if (JSON.stringify(servers["loki-mode"]) === JSON.stringify(entry)) {
    out(`loki-mode already registered in ${file}\n`);
    return 0;
  }
  servers["loki-mode"] = entry;
  if (exists)
    copyFileSync(file, `${file}.bak`);
  else
    mkdirSync(dirname(file) || ".", { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  out(`Registered loki-mode in ${file}\n`);
  return 0;
}

export function runInstall(args: readonly string[], cwd: string = process.cwd(), home: string = process.env["HOME"] || homedir()): number {
  let client = "";
  let scope = "";
  let print = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--client")
      client = args[++i] ?? "";
    else if (a.startsWith("--client="))
      client = a.slice("--client=".length);
    else if (a === "--project")
      scope = "project";
    else if (a === "--global")
      scope = "global";
    else if (a === "--print")
      print = true;
    else if (a === "--help" || a === "-h" || a === "help") {
      out(INSTALL_HELP);
      return 0;
    }
    else {
      err(`Unknown option for loki mcp install: ${a}\n${INSTALL_HELP}`);
      return 2;
    }
  }
  if (!["claude", "cursor", "vscode", "windsurf"].includes(client)) {
    err(`loki mcp install: --client must be one of claude, cursor, vscode, windsurf (got: ${client || "none"})\n`);
    return 2;
  }
  if (client === "claude") {
    const cmd = ["claude", "mcp", "add", ...(scope === "project" ? ["--scope", "project"] : scope === "global" ? ["--scope", "user"] : []), "loki-mode", "--", "npx", "-y", "loki-mode", "mcp"];
    const have = spawnSync("claude", ["--version"], { stdio: "ignore" }).status === 0;
    if (print || !have) {
      if (!print)
        err("claude CLI not found on PATH; run this command yourself:\n");
      out(`${cmd.join(" ")}\n`);
      return 0;
    }
    return spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit" }).status ?? 1;
  }
  let file: string;
  let top = "mcpServers";
  let type: string | null = null;
  if (client === "cursor")
    file = scope === "global" ? join(home, ".cursor", "mcp.json") : join(cwd, ".cursor", "mcp.json");
  else if (client === "vscode") {
    top = "servers";
    type = "stdio";
    if (scope === "global") {
      err("loki mcp install: vscode supports --project only (workspace .vscode/mcp.json)\n");
      return 2;
    }
    file = join(cwd, ".vscode", "mcp.json");
  }
  else {
    if (scope === "project") {
      err("loki mcp install: windsurf supports --global only (~/.codeium/windsurf/mcp_config.json)\n");
      return 2;
    }
    file = join(home, ".codeium", "windsurf", "mcp_config.json");
  }
  if (print) {
    err(`Would write to ${file}\n`);
    out(`${JSON.stringify({ [top]: { "loki-mode": entryFor(type) } }, null, 2)}\n`);
    return 0;
  }
  return jsonMerge(file, top, type);
}

interface ServeArgs {
  transport: "stdio" | "http";
  port: number | null;
  readOnly: boolean;
  help: boolean;
  bad: string | null;
  writeDiagnostics: boolean;
  checkSymbols: boolean;
  root: string | null;
}

function parseServe(args: readonly string[]): ServeArgs {
  const o: ServeArgs = { transport: "stdio", port: null, readOnly: false, help: false, bad: null, writeDiagnostics: false, checkSymbols: false, root: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--help" || a === "-h" || a === "help")
      o.help = true;
    else if (a === "--yes" || a === "--")
      continue; // the retired Python launcher took both (install consent, end of its own flags): a client config that has them keeps starting
    else if (a === "--read-only")
      o.readOnly = true;
    else if (a === "--write-diagnostics")
      o.writeDiagnostics = true;
    else if (a === "--check-symbols")
      o.checkSymbols = true;
    else if (a === "--root")
      o.root = args[++i] ?? null;
    else if (a.startsWith("--root="))
      o.root = a.slice("--root=".length);
    else if (a === "--transport" || a.startsWith("--transport=")) {
      const v = a === "--transport" ? args[++i] : a.slice("--transport=".length);
      if (v !== "stdio" && v !== "http")
        o.bad = `--transport must be stdio or http (got: ${v ?? "none"})`;
      else
        o.transport = v;
    }
    else if (a === "--port" || a.startsWith("--port=")) {
      const v = a === "--port" ? args[++i] : a.slice("--port=".length);
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 65535)
        o.bad = `--port must be a port number (got: ${v ?? "none"})`;
      else
        o.port = n;
    }
    else
      o.bad = `unknown option: ${a}`;
  }
  return o;
}

export async function runMcp(args: readonly string[]): Promise<number> {
  if (args[0] === "install")
    return runInstall(args.slice(1));
  const lsp = args[0] === "lsp";
  const o = parseServe(lsp ? args.slice(1) : args);
  if (o.help) {
    out(HELP);
    return 0;
  }
  if (o.bad) {
    err(`loki mcp: ${o.bad}\n`);
    return 2;
  }
  if (!lsp && (o.writeDiagnostics || o.checkSymbols || o.root !== null)) {
    err("loki mcp: --write-diagnostics, --check-symbols and --root belong to `loki mcp lsp`\n");
    return 2;
  }
  if (lsp) {
    const { serveLsp } = await import("../mcp/lsp_server.ts");
    return serveLsp({ transport: o.transport, port: o.port ?? 8422, writeDiagnostics: o.writeDiagnostics, checkSymbols: o.checkSymbols, root: o.root });
  }
  const { serveStdio, serveHttp } = await import("../mcp/server.ts");
  if (o.transport === "http") {
    const s = await serveHttp(o.port ?? 8421, { readOnly: o.readOnly });
    err(`loki mcp: listening on http://127.0.0.1:${s.port}/mcp (${process.env["LOKI_MCP_AUTH_TOKEN"] ? "bearer token required" : "loopback only, no token"})\n`);
    await new Promise<void>((resolve) => {
      process.once("SIGINT", resolve);
      process.once("SIGTERM", resolve);
    });
    await s.close();
    return 0;
  }
  return serveStdio({ readOnly: o.readOnly });
}
