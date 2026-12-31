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
