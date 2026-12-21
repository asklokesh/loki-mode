// `loki mcp lsp`: the language-server proxy as its own MCP server (name loki-mode-lsp-proxy), plus the two one-shot modes the quality gate and the
// acceptance check use. Tool results are the plain JSON of each tool, as the proxy always answered; the result contract of the main server is not applied.
import { resolve } from "node:path";
import { cleanupAllClients, checkSymbols, detectLsps, LSP_TOOLS, writeDiagnosticsArtifact } from "./lsp.ts";
import { serveHttp, serveStdio, type ServerOptions } from "./server.ts";

export const LSP_SERVER_OPTIONS: ServerOptions = {
  name: "loki-mode-lsp-proxy",
  instructions: "Loki Mode LSP proxy: find references, go to definition, symbol-at-position via on-PATH language servers.",
  tools: LSP_TOOLS,
  resources: [],
  prompts: false,
  contract: false,
};

export interface LspServeArgs {
  transport: "stdio" | "http";
  port: number;
  writeDiagnostics?: boolean;
  checkSymbols?: boolean;
  root?: string | null;
}

/** Serve until the client closes (stdio) or the process is told to stop (http); every language server started is shut down on the way out. */
export async function serveLsp(a: LspServeArgs): Promise<number> {
  const root = a.root ? resolve(a.root) : null;
  if (a.checkSymbols) {
    // One-shot symbol probe for the acceptance check: names on stdin, one per line; JSON on stdout.
    const input = await new Response(Bun.stdin.stream()).text();
    const symbols = input.split("\n").map((l) => l.trim()).filter(Boolean);
    process.stdout.write(`${JSON.stringify(await checkSymbols(symbols, root ?? process.cwd()))}\n`);
    return 0;
  }
  if (a.writeDiagnostics) {
    try {
      process.stdout.write(`${JSON.stringify(await writeDiagnosticsArtifact(root ?? process.cwd()))}\n`);
    }
    finally {
      await cleanupAllClients();
    }
    return 0;
  }
  const stop = async (): Promise<void> => { await cleanupAllClients(); };
  process.once("SIGTERM", () => { void stop().then(() => process.exit(0)); });
  process.stderr.write(`loki mcp lsp: detected language servers: ${Object.keys(detectLsps()).sort().join(", ") || "none"}\n`);
  try {
    if (a.transport === "http") {
      const s = await serveHttp(a.port, LSP_SERVER_OPTIONS);
      process.stderr.write(`loki mcp lsp: listening on http://127.0.0.1:${s.port}/mcp (${process.env["LOKI_MCP_AUTH_TOKEN"] ? "bearer token required" : "loopback only, no token"})\n`);
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await s.close();
      return 0;
    }
    return await serveStdio(LSP_SERVER_OPTIONS);
  }
  finally {
    await stop();
  }
}
