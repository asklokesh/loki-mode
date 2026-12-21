// The language-server proxy server (`loki mcp lsp`) arrives with the next commit; until then the subcommand says so.
export async function serveLsp(_a: { transport: "stdio" | "http"; port: number; writeDiagnostics?: boolean; checkSymbols?: boolean; root?: string | null }): Promise<number> {
  process.stderr.write("loki mcp lsp: not available in this build\n");
  return 2;
}
