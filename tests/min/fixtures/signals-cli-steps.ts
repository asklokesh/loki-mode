import "./home-guard.ts";
// loki control signals list prints the steps of each incident. A stand-in fetch answers for the Hub: no server, no network.
// New file: no driver owned the text the signals command prints.
import { join } from "node:path";

const ROOT = process.argv[2]!;
const { signalsCmd } = await import(join(ROOT, "loki-ts/src/commands/signals.ts"));

let body = "";
globalThis.fetch = (async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

async function list(value: unknown, ...flags: string[]): Promise<{ rc: number; text: string }> {
  body = JSON.stringify(value);
  let text = "";
  const write = process.stdout.write;
  process.stdout.write = ((s: string) => { text += s; return true; }) as typeof process.stdout.write;
  try { return { rc: await signalsCmd(["list", ...flags], { LOKI_CONTROL_TOKEN: "t" }, { url: "http://hub.invalid" }), text }; }
  finally { process.stdout.write = write; }
}
const check = (name: string, ok: boolean, got: string): void => { console.log(ok ? `PASS: ${name}` : `FAIL: ${name}: ${JSON.stringify(got)}`); };

const step = (id: string, more: Record<string, unknown> = {}) => ({ id, state: "done", say: `say-${id}`, at: null, by: null, link: null, ...more });
const row = (more: Record<string, unknown> = {}) => ({ id: "p1", state: "open", title: "Checkout fails", why: "3 signals", repo: "acme/shop", ...more });
const of = (r: unknown) => ({ say: "1 proposal", proposals: [r] });
const head = "1 proposal\np1  open  Checkout fails\n    3 signals (acme/shop)\n";

// Sent out of the usual order, so only the server's order passes.
const ids = ["recovered", "live", "review", "case", "fix", "cause", "reported"];
const labels = ["Recovered", "On production", "Reviewed", "Test that catches it", "Fix", "Cause", "Reported"];
const seven = await list(of(row({ incident: { steps: ids.map((id) => step(id)) } })));
check("seven steps print in the server's order", seven.rc === 0 && seven.text === head + ids.map((id, i) => `    ${labels[i]!.padEnd(20)}  done  say-${id}\n`).join(""), seven.text);

const long = `https://example.com/${"a".repeat(150)}`;
const parts = await list(of(row({ incident: { steps: [
  step("fix", { say: "a\u001b[2Jb\nforged", at: "2026-12-30T10:00:00Z", by: "Sam", link: long }),
  step("cause", { state: "unknown", by: "Sam", link: "javascript:x" }),
  step("rollback", { state: "failed", at: "2026-12-30T11:00:00Z" }),
] } })));
check("an escape sequence and a newline print as ?, and at, by and a long https link are whole",
  parts.text.includes(`done  a?[2Jb?forged (2026-12-30 10:00 UTC, by Sam)\n      ${long}\n`) && !parts.text.includes("\u001b"), parts.text);
check("a link that is not https is not printed, and an unknown step says unknown", parts.text.includes("unknown  say-cause (by Sam)\n") && !parts.text.includes("javascript:"), parts.text);
check("an id outside the seven is printed as its label", parts.text.includes(`    ${"rollback".padEnd(20)}  failed  say-rollback (2026-12-30 11:00 UTC)\n`), parts.text);

for (const incident of [{}, { steps: [] }]) {
  const none = await list(of(row({ incident })));
  check("an incident with no steps says to update the Hub", none.text === `${head}    Steps: this Hub does not send them. Update it.\n`, none.text);
}

const json = of(row({ title: "x\u001by", incident: { steps: [step("fix")] } }));
const raw = await list(json, "--json");
check("--json output is the body", raw.rc === 0 && raw.text === `${JSON.stringify(json)}\n`, raw.text);

for (const incident of [null, undefined]) {
  const plain = await list(of(row({ incident })));
  check("a proposal that is no incident prints as before", plain.text === head, plain.text);
}

// source-add under a name in use replaces that sender's secret and settings, so it needs --yes.
const calls: string[] = [];
let listStatus = 200;
globalThis.fetch = (async (_u: string, init?: RequestInit) => {
  calls.push(init?.method ?? "GET");
  return new Response(JSON.stringify({ say: "ok", sources: [{ id: "s1", kind: "otlp", name: "desk", address: "a", mark: "m", removed: false }, { id: "s2", kind: "otlp", name: "old", address: "a", mark: "m", removed: true }] }), { status: listStatus });
}) as unknown as typeof fetch;
async function add(name: string, ...more: string[]): Promise<{ rc: number; text: string; calls: string }> {
  calls.length = 0;
  let text = "";
  const out = process.stdout.write, err = process.stderr.write;
  process.stdout.write = process.stderr.write = ((s: string) => { text += s; return true; }) as typeof process.stdout.write;
  try { return { rc: await signalsCmd(["source-add", "otlp", name, "--secret", "S", ...more], { LOKI_CONTROL_TOKEN: "t" }, { url: "http://hub.invalid" }), text, calls: calls.join(" ") }; }
  finally { process.stdout.write = out; process.stderr.write = err; }
}
const taken = await add(" desk ");
check("source-add does not replace a source of the same name", taken.rc === 1 && taken.calls === "GET" && taken.text.includes("A source named desk exists.") && taken.text.includes("--yes"), JSON.stringify(taken));
const forced = await add("desk", "--yes");
check("source-add --yes replaces it", forced.rc === 0 && forced.calls === "PUT", JSON.stringify(forced));
const freed = await add("old");
check("a removed source's name is free", freed.rc === 0 && freed.calls === "GET PUT", JSON.stringify(freed));
listStatus = 503;
const unread = await add("new");
check("source-add saves nothing when the list cannot be read", unread.rc === 1 && unread.calls === "GET" && unread.text.includes("Nothing was saved"), JSON.stringify(unread));
