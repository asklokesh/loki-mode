// Parts fixture: the list from a folder of made-up result files, a broken file read as "not run", off and on in a
// throwaway HOME, a default part refused, and stand-in endpoints (no tool calls: cannot build; both: can build).
// Every endpoint here is a stand-in served from this process. Usage: HOME=<throwaway> bun tests/min/fixtures/parts.ts <repo root> <work dir>
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(process.argv[2] ?? process.cwd());
const W = resolve(process.argv[3] ?? ".");
const HOME = join(W, "home");
mkdirSync(HOME, { recursive: true });
process.env["HOME"] = HOME;
process.env["LOKI_PARTS_ROOT"] = join(W, "install");
const dir = join(W, "install", "providers", "conformance");
mkdirSync(join(dir, "deploy"), { recursive: true });
mkdirSync(join(dir, "notices"), { recursive: true });
writeFileSync(join(dir, "older-file.json"), "{}");
const part = (contract: string, adapter: string, extra: Record<string, unknown>) => ({ contract, adapter, title: adapter, default: false, stand_in: false, can: ["a thing"], cannot: [], key_where: null, secret_names: [], mark: "not run", against: null, checked_at: null, loki_version: "13.12.0", failed: [], removable: true, remove_instead: null, ...extra });
writeFileSync(join(dir, "deploy", "alpha.json"), JSON.stringify(part("deploy", "alpha", { mark: "stand-in", against: "a local stand-in", checked_at: "2026-12-22T00:00:00Z" })));
writeFileSync(join(dir, "deploy", "basic.json"), JSON.stringify(part("deploy", "basic", { default: true, removable: false, remove_instead: "Pick another target" })));
writeFileSync(join(dir, "notices", "broken.json"), "{ not json");

const { listParts, setPartOff, MARK_WORDS } = await import(join(ROOT, "loki-ts/src/util/parts.ts"));
const { probeModel } = await import(join(ROOT, "loki-ts/src/providers/model_probe.ts"));
const { partOff } = await import(join(ROOT, "loki-ts/src/util/parts_off.ts"));
let bad = 0;
const check = (okv: boolean, say: string): void => { console.log(`${okv ? "ok" : "bad"}: ${say}`); if (!okv) bad++; };

const ps = listParts();
check(ps.length === 3 && !ps.some((p: { id: string }) => p.id.includes("older")), "three parts listed; the older file directly in conformance is skipped");
check(ps.find((p: { id: string }) => p.id === "deploy/alpha")?.mark === "stand-in" && MARK_WORDS["stand-in"] === "passed on a stand-in", "a made-up result file reads as passed on a stand-in");
const br = ps.find((p: { id: string }) => p.id === "notices/broken");
check(br?.mark === "not run" && br.failed.length > 0, "a broken file reads not run with the reason in failed");
check(!setPartOff("deploy/basic", true).ok && !partOff("deploy/basic"), "a default part is refused");
check(setPartOff("deploy/alpha", true).ok && partOff("deploy/alpha") && listParts().find((p: { id: string }) => p.id === "deploy/alpha")?.off === true, "off is written and read back");
check(setPartOff("deploy/alpha", false).ok && !partOff("deploy/alpha"), "on puts it back");

const serve = (tools: boolean, usage: boolean) => Bun.serve({ port: 0, fetch(req) {
  const u = new URL(req.url);
  if (u.pathname === "/v1/models") return Response.json({ data: [{ id: "stand-in-model" }] });
  if (u.pathname === "/v1/chat/completions") {
    const message = tools ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "write_file", arguments: "{}" } }] } : { role: "assistant", content: "hello" };
    return Response.json({ choices: [{ message }], ...(usage ? { usage: { prompt_tokens: 5, completion_tokens: 3 } } : {}) });
  }
  return new Response("no", { status: 404 });
} });
const a = serve(false, true); const b = serve(true, true); const c = serve(true, false);
const pa = await probeModel(`http://127.0.0.1:${a.port}`); const pb = await probeModel(`http://127.0.0.1:${b.port}`); const pc = await probeModel(`http://127.0.0.1:${c.port}`);
const none = await probeModel("http://127.0.0.1:1");
a.stop(true); b.stop(true); c.stop(true);
check(pa.verdict === "cannot call tools, so not for building", "an endpoint with no tool calls is called unable to build");
check(pb.verdict === "can build" && pb.model === "stand-in-model", "an endpoint with a tool call and use numbers is called can build");
check(pc.verdict === "tests and small edits only", "a tool call with no use numbers is tests and small edits only");
check(none.verdict === "did not answer", "no answer reads did not answer");
check(!JSON.stringify(pb).includes("Bearer"), "no key in any field");
process.exit(bad ? 1 : 0);
