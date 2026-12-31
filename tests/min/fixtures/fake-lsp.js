import "./home-guard.ts";
// A stand-in language server for tests/min/mcp-lsp.ts: speaks LSP over stdio (Content-Length framing) and answers from a fixed table.
// Flags: --stdio is accepted and ignored. A file whose text contains BAD gets one error diagnostic; the server republishes on didChange.
const out = (m) => {
  const b = Buffer.from(JSON.stringify(m));
  process.stdout.write(`Content-Length: ${b.length}\r\n\r\n`);
  process.stdout.write(b);
};

const docs = new Map();
const publish = (uri) => {
  const t = docs.get(uri) ?? "";
  if (t.includes("SILENT"))
    return;
  const diagnostics = [];
  if (t.includes("BAD"))
    diagnostics.push({ severity: 1, message: "bad token", range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, source: "fake" });
  if (t.includes("WARN"))
    diagnostics.push({ severity: 2, message: "warn token", range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } }, source: "fake" });
  out({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
};

const SYMBOLS = [{ name: "loadConfig", kind: 12, containerName: "cfg", location: { uri: "file:///x/cfg.ts", range: { start: { line: 4, character: 0 }, end: { line: 9, character: 1 } } } }, { name: "Config", kind: 5, containerName: "", location: { uri: "file:///x/cfg.ts", range: { start: { line: 1, character: 0 }, end: { line: 2, character: 1 } } } }, { name: "configure", kind: 12, containerName: "", location: { uri: "file:///x/b.ts", range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } } } }];
for (let i = 0; i < 30; i++)
  SYMBOLS.push({ name: `cfgHelper${i}`, kind: 12, containerName: "h", location: { uri: `file:///x/h${i}.ts`, range: { start: { line: i, character: 0 }, end: { line: i, character: 5 } } } });
SYMBOLS.push({ name: "HelperShape", kind: 23, containerName: "", location: { uri: "file:///x/s.ts", range: { start: { line: 0, character: 0 }, end: { line: 1, character: 1 } } } });
let buf = Buffer.alloc(0);
process.stdin.on("data", (c) => {
  buf = Buffer.concat([buf, c]);
  for (;;) {
    const at = buf.indexOf("\r\n\r\n");
    if (at < 0)
      return;
    const m = /content-length: (\d+)/i.exec(buf.subarray(0, at).toString());
    const len = Number(m[1]);
    if (buf.length < at + 4 + len)
      return;
    const msg = JSON.parse(buf.subarray(at + 4, at + 4 + len).toString());
    buf = buf.subarray(at + 4 + len);
    handle(msg);
  }
});

function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize")
    return out({ jsonrpc: "2.0", id, result: { capabilities: { textDocumentSync: 1 } } });
  if (method === "textDocument/didOpen") {
    docs.set(params.textDocument.uri, params.textDocument.text);
    process.stderr.write("");
    return setTimeout(() => publish(params.textDocument.uri), 30);
  }
  if (method === "textDocument/didChange") {
    docs.set(params.textDocument.uri, params.contentChanges[0].text);
    return setTimeout(() => publish(params.textDocument.uri), 30);
  }
  // as real servers do, a closed file is answered with an empty set
  if (method === "textDocument/didClose") {
    docs.delete(params.textDocument.uri);
    return out({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri: params.textDocument.uri, diagnostics: [] } });
  }
  if (method === "shutdown")
    return out({ jsonrpc: "2.0", id, result: null });
  if (method === "exit")
    process.exit(0);
  if (id === undefined)
    return;
  const uri = params?.textDocument?.uri;
  if (method === "textDocument/references")
    return out({ jsonrpc: "2.0", id, result: [{ uri, range: { start: { line: params.position.line, character: params.position.character }, end: { line: params.position.line, character: params.position.character + 1 } } }, ...(params.context?.includeDeclaration ? [{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] : [])] });
  if (method === "textDocument/definition")
    return out({ jsonrpc: "2.0", id, result: { uri: "file:///x/def.ts", range: { start: { line: 7, character: 2 }, end: { line: 7, character: 9 } } } });
  if (method === "textDocument/hover")
    return out({ jsonrpc: "2.0", id, result: { contents: { kind: "markdown", value: `hover at ${params.position.line}:${params.position.character}` } } });
  if (method === "workspace/symbol") {
    const q = String(params.query).toLowerCase();
    // What the server holds: one entry per open document, "<uri> <text>".
    if (q === "open-docs")
      return out({ jsonrpc: "2.0", id, result: [...docs].map(([u, text]) => ({ name: `${u} ${text}`, kind: 1 })) });
    return setTimeout(() => out({ jsonrpc: "2.0", id, result: SYMBOLS.filter((s) => s.name.toLowerCase().includes(q)) }), q === "slow" ? 1500 : 0);
  }
  out({ jsonrpc: "2.0", id, error: { code: -32601, message: `no ${method}` } });
}
