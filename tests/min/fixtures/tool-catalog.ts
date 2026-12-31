import "./home-guard.ts";
// The catalog of outside tools (loki-ts/src/integrations/tool_catalog.ts, providers/tools/*.json): every shipped file loads, a bad file is named and
// left out, and addressOf and issuerOf refuse a value that would change the address. Prints ok/bad lines, exits 1 on any bad. Reads files only.
// Usage: bun tool-catalog.ts <repo root> <workdir>
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!, WORK = process.argv[3]!;
const { addressOf, catalog, catalogProblems, issuerOf } = await import(join(ROOT, "loki-ts/src/integrations/tool_catalog.ts"));
let bad = 0;
const check = (name: string, ok: boolean): void => { console.log(`${ok ? "ok" : "bad"}: ${name}`); if (!ok) bad++; };

const env = { LOKI_PARTS_ROOT: ROOT };
const files = readdirSync(join(ROOT, "providers/tools")).filter((f) => f.endsWith(".json"));
const rows = catalog(env);
check("every file loads", files.length >= 8 && rows.length === files.length && catalogProblems(env).length === 0);
check("rows are by title", rows.map((r: any) => r.title).join() === rows.map((r: any) => r.title).sort((a: string, b: string) => a.localeCompare(b)).join());
check("every note list ends the same way", rows.every((r: any) => r.notes.at(-1) === "Not checked against the vendor's own service."));

const tools = join(WORK, "providers/tools");
mkdirSync(tools, { recursive: true });
cpSync(join(ROOT, "providers/tools/github.json"), join(tools, "github.json"));
writeFileSync(join(tools, "broken.json"), "{");
writeFileSync(join(tools, "plain.json"), JSON.stringify({ ...rows.find((r: any) => r.id === "github"), id: "plain", address: "http://example.com/mcp" }));
const planted = { LOKI_PARTS_ROOT: WORK };
const problems: string[] = catalogProblems(planted);
check("a bad file is left out and named", catalog(planted).map((r: any) => r.id).join() === "github" && problems.length === 2
  && problems.some((p) => p.startsWith("providers/tools/broken.json: ")) && problems.some((p) => p.startsWith("providers/tools/plain.json: ")));

const gitlab = rows.find((r: any) => r.id === "gitlab");
check("a host name fills the address", addressOf(gitlab, { instance: "gitlab.example.com" }).address === "https://gitlab.example.com/api/v4/mcp");
for (const v of ["evil.example/x", "a@evil.example", "host:8443", "..", "a b", ""]) check(`addressOf refuses ${JSON.stringify(v)}`, "no" in addressOf(gitlab, { instance: v }));

const base = rows.find((r: any) => r.id === "github");
const plant = (id: string, over: object): void => writeFileSync(join(tools, `${id}.json`), JSON.stringify({ ...base, id, ...over }));
const site = { name: "site", label: "Site" };
plant("open", { address: "https://mcp.{site}/mcp", fields: [site] });
plant("listed", { address: "https://mcp.{site}/mcp", fields: [{ ...site, allowed: ["vendor.example"] }] });
plant("signin", { issuer: "https://login.example.com/{tenant}/v2.0", fields: [{ name: "tenant", label: "Tenant" }] });
plant("stray", { issuer: "https://login.example.com/{tenant}/v2.0" });
const now = catalog(planted);
check("a field that ends a host needs a list, and an issuer place needs a field", now.map((r: any) => r.id).sort().join() === "github,listed,signin");
const listed = now.find((r: any) => r.id === "listed"), signin = now.find((r: any) => r.id === "signin");
check("a listed value fills the host", addressOf(listed, { site: "vendor.example" }).address === "https://mcp.vendor.example/mcp");
check("addressOf refuses a second domain", "no" in addressOf(listed, { site: "evil.example" }));
check("issuerOf fills the issuer", issuerOf(signin, { tenant: "abc-123" }).issuer === "https://login.example.com/abc-123/v2.0");
check("issuerOf refuses a path", "no" in issuerOf(signin, { tenant: "a/b" }));
process.exit(bad ? 1 : 0);
