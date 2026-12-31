import "./home-guard.ts";
// Parts fixture: the list from a folder of made-up result files, a broken file read as "not run", off and on in a
// throwaway HOME, a default part refused, and stand-in endpoints (no tool calls: cannot build; both: can build).
// Every endpoint here is a stand-in served from this process. Usage: HOME=<throwaway> bun tests/min/fixtures/parts.ts <repo root> <work dir>
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
const part = (contract: string, adapter: string, extra: Record<string, unknown>) => ({ contract, adapter, title: adapter, default: false, stand_in: false, can: ["a thing"], cannot: [], key_where: null, secret_names: [], mark: "not run", against: null, checked_at: null, loki_version: "13.11.0", failed: [], removable: true, remove_instead: null, ...extra });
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
process.env["LOKI_E10_STAGE"] = "build";
const inside = setPartOff("deploy/alpha", true);
check(!inside.ok && /session/.test(inside.note) && !partOff("deploy/alpha"), "a build session cannot turn a part off");
delete process.env["LOKI_E10_STAGE"];
mkdirSync(join(HOME, ".loki"), { recursive: true });
writeFileSync(join(HOME, ".loki", "parts-off.json"), JSON.stringify({ off: ["deploy/basic"] }));
check(listParts().find((p: { id: string }) => p.id === "deploy/basic")?.off === false, "a part with no switch, typed into the file by hand, is not shown as removed");
rmSync(join(HOME, ".loki", "parts-off.json"));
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
const d = Bun.serve({ port: 0, fetch: (req) => new URL(req.url).pathname === "/v1/models" ? Response.json({ data: [{ id: "stand-in-model" }] }) : new Response("{}", { status: 401 }) });
const e = Bun.serve({ port: 0, fetch: () => new Response("{}", { status: 403 }) });
const pd = await probeModel(`http://127.0.0.1:${d.port}`, { ...process.env, LOKI_MODEL_API_KEY: "stand-in-key" }), pe = await probeModel(`http://127.0.0.1:${e.port}`, { ...process.env, LOKI_MODEL_API_KEY: "" });
const route = await probeModel("custom/x", { ...process.env, LOKI_MODEL_BASE_URL: "http://127.0.0.1:1" });
const cli = (...argv: string[]): { out: string; err: string; rc: number } => { const p = Bun.spawnSync(["bun", join(ROOT, "loki-ts/src/cli.ts"), "doctor", ...argv], { env: { ...process.env, LOKI_CONTROL: "0", LOKI_MODEL_API_KEY: "stand-in-key" } as Record<string, string> }); return { out: p.stdout.toString(), err: p.stderr.toString(), rc: p.exitCode }; };
const at = `127.0.0.1:${b.port}`, list = cli("--parts"), typo = cli("--parts", "deploy/alpha", "--tset"), ask = await (async () => { const p = Bun.spawn(["bun", join(ROOT, "loki-ts/src/cli.ts"), "doctor", "--model", `http://127.0.0.1:${b.port}`], { env: { ...process.env, LOKI_CONTROL: "0", LOKI_MODEL_API_KEY: "stand-in-key" } as Record<string, string>, stdout: "pipe", stderr: "pipe" }); return { out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() }; })();
const says = async (name: string, chat: () => Response, other: () => Response = () => new Response("no", { status: 404 })) => probeModel(name, { ...process.env, OPENROUTER_API_KEY: "", LOKI_MODEL_API_KEY: "" }, (async (u: string | URL | Request) => String(u).endsWith("/v1/models") ? Response.json({ data: [{ id: "m" }] }) : String(u).endsWith("/v1/messages") ? other() : chat()) as typeof fetch);
const keyless = await says("openrouter/a/b", () => new Response("{}", { status: 401 }), () => new Response("{}", { status: 401 }));
const limited = await says("http://127.0.0.1:9", () => new Response("{}", { status: 429 }));
const cutOa = await says("http://127.0.0.1:9", () => Response.json({ choices: [{ finish_reason: "length", message: { content: "" } }] }));
const cutAn = await says("http://127.0.0.1:9", () => new Response("no", { status: 404 }), () => Response.json({ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "x" }] }));
d.stop(true); e.stop(true);
a.stop(true); b.stop(true); c.stop(true);
check(pa.verdict === "cannot call tools, so not for building", "an endpoint with no tool calls is called unable to build");
check(pb.verdict === "can build" && pb.model === "stand-in-model", "an endpoint with a tool call and use numbers is called can build");
check(pc.verdict === "tests and small edits only", "a tool call with no use numbers is tests and small edits only");
check(none.verdict === "did not answer", "no answer reads did not answer");
check(none.note === "Nothing answered at this address.", "no answer says nothing answered at the address");
check(pd.verdict === "refused the request" && /did not take the key in LOKI_MODEL_API_KEY/.test(pd.note) && !JSON.stringify(pd).includes("stand-in-key"), "a key the endpoint does not take is named, not called a silent endpoint");
check(pe.verdict === "refused the request" && /wants a key.*LOKI_MODEL_API_KEY/.test(pe.note), "an endpoint that wants a key says which setting holds it");
check(/Nothing answered at this address/.test(route.note), "a model named by a route whose server is down says nothing answered");
check(ask.err.includes(at) && ask.err.includes("LOKI_MODEL_API_KEY") && !`${ask.out}${ask.err}`.includes("stand-in-key"), "the command says where the key goes before it asks");
check(list.rc === 0 && list.out.includes("loki doctor --parts <id> --test") && !/loki (start|setup|init)/.test(list.out), "the list says how to test and remove a part, and no other next step");
check(typo.rc === 1 && typo.err.includes("--tset"), "an option it does not know is refused");
check(!JSON.stringify(pb).includes("Bearer"), "no key in any field");
check(/Set OPENROUTER_API_KEY to one it takes/.test(keyless.note), `a route with no key names the setting that route reads: ${keyless.note}`);
check(/it answered 429/.test(limited.note), `a limit is not hidden by the 404 of the other API: ${limited.note}`);
check([cutOa, cutAn].every((p) => p.verdict === "did not answer" && /not known/.test(p.note)), "a reply cut at the length limit is not called unable to call tools");
delete process.env["LOKI_PARTS_ROOT"]; // the parts Loki comes with
const looked = cli("--parts", "deploy/rehearsal", "--test"), said = JSON.parse(cli("--parts", "deploy/rehearsal", "--test", "--json").out || "{}");
check(looked.rc === 0 && /^deploy\/rehearsal: nothing is missing\. .*It was not called, so this does not say that it works/m.test(looked.out) && !/passed/.test(looked.out), `a part that was only looked at is not said to have passed: ${looked.out}${looked.err}`);
check(said.ok === true && said.called === false, `its answer says that the part was not called: ${JSON.stringify(said)}`);
process.exit(bad ? 1 : 0);
