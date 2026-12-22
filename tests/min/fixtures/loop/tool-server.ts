// A tool server with one tool, on the raw protocol, for the loop leg of tests/min/providers-supported.sh. New file: no fixture is an MCP server over stdio.
for await (const line of console) {
  const m = JSON.parse(line);
  const say = (result: unknown): void => console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  if (m.method === "initialize") say({ protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "sums", version: "1" } });
  if (m.method === "tools/list") say({ tools: [{ name: "add", description: "adds two numbers", inputSchema: { type: "object" } }] });
  if (m.method === "tools/call") say({ content: [{ type: "text", text: `sum ${m.params.arguments.a + m.params.arguments.b}` }] });
}
