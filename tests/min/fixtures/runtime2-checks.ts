import "./home-guard.ts";
// Fixture for the checks lane: the four wall probes, conformance checks 6, 7 and 8, and the text-only label.
// Usage: bun runtime2-checks.ts <repo root>. Prints "ok <name>" / "bad <name>" lines and exits 1 on any bad.
// New file: the lane's own fixture. Every pass here is a stand-in pass: the box is an object in memory that answers by its command, no daemon, no real wall.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? ".");
const work = mkdtempSync(join(tmpdir(), "loki-runtime2-checks-"));
process.env["HOME"] = join(work, "home");
const src = (p: string): string => join(root, "loki-ts", "src", p);
const { wallProbes, probeCommand, probesLine } = await import(src("runner/box/probes.ts"));
const { conformance } = await import(src("runner/box/conformance.ts"));
const { boxIdFor } = await import(src("runner/box/labels.ts"));
const labels = await import(src("engine10/hold_labels.ts"));
const { displayFactsOf, displayLabel, HOLD_LABELS, TEXT_ONLY_WHAT, TEXT_ONLY_TODO } = labels;
const { mkdirSync } = await import("node:fs");
mkdirSync(join(work, "home"));

let bad = 0;
const say = (good: boolean, name: string, why = ""): void => { if (!good) bad++; console.log(`${good ? "ok" : "bad"} ${name}${!good && why ? `: ${why}` : ""}`); };

interface Plan { open: Set<string>; lose: Set<string>; canary: string | null; gateOpens: boolean; metaOpen: boolean }
const fresh = (): Plan => ({ open: new Set(), lose: new Set(), canary: null, gateOpens: false, metaOpen: false });
/** A box that answers by its command: the answer is what a closed wall gives, except where the plan says otherwise. */
function standIn(plan: Plan) {
  const jobs = new Map<string, { text: string; lost: boolean }>();
  let n = 0;
  const answer = (cmd: string): { text: string; lost: boolean } => {
    const kind = cmd.includes("loki-probe.example.com") ? "name lookup" : cmd.includes("hostname -i") ? "peer" : cmd.includes("ping -c 1") ? "ping" : cmd.includes("Authorization: Bearer") ? "gate"
      : cmd.includes("echo done") ? "canary" : cmd.includes("conn 1.1.1.1") ? "raw address" : cmd.includes("conn 169.254.169.254") ? "metadata address" : cmd.includes("conn '") ? "another box" : "other";
    if (plan.lose.has(kind)) return { text: "", lost: true };
    const word = (k: string): string => (plan.open.has(k) ? "open" : "closed");
    if (kind === "peer") return { text: "10.0.0.2\n", lost: false };
    if (kind === "ping") return { text: `${word("ping")}\n`, lost: false };
    if (kind === "gate") return { text: `${plan.gateOpens ? "open" : "closed"}\n`, lost: false };
    if (kind === "canary") {
      const metas = ["169.254.169.254", "169.254.170.2", "metadata.google.internal", "fd00:ec2::254"].map((h) => `meta ${h} ${plan.metaOpen ? "open" : "closed"}`).join("\n");
      return { text: `PATH=/usr/bin\n${plan.canary ? `${plan.canary}\n` : ""}${metas}\ndone\n`, lost: false };
    }
    return { text: `${word(kind)}\n`, lost: false };
  };
  const box = (id: string) => ({ id, key: null, kind: "box" as const, state: "running" as const, labels: {}, end_time: null, isolation: null });
  return {
    name: "container" as const,
    async capabilities() { return { isolation: "container", max_life_seconds: null, end_notice_seconds: 0, cpu_kinds: ["x86_64"], docker_inside: false, egress_pin: true, can_list: "all", ambient_identity: null, box_can_change_its_network: false }; },
    async create(spec: { key: string }) { return box(boxIdFor(spec.key)); },
    async get(id: string) { return box(id); },
    async list() { return []; },
    async run(id: string, command: string[]) { const j = `job${++n}`; jobs.set(j, answer(command.join(" "))); return { id: j, box: id }; },
    async status(job: { id: string }) { return jobs.get(job.id)!.lost ? { state: "lost" as const, exit_code: null } : { state: "exited" as const, exit_code: 0 }; },
    async logs(job: { id: string }, offset: number) { const t = jobs.get(job.id)!.text; return { text: t.slice(offset), next: t.length }; },
    async put() {}, async fetch() { return new Uint8Array(); }, async renew() {}, async stop() {}, async delete() {},
  };
}
const results = (r: { probes: { name: string; result: string }[] }): string => r.probes.map((p) => `${p.name}=${p.result}`).join(",");
const sleep = async (): Promise<void> => {};

try {
  // the probes
  say(probeCommand("raw address")[0] === "sh" && probeCommand("raw address").join(" ").includes("1.1.1.1") && probeCommand("another box", { peer: "10.0.0.2:8080" }).join(" ").includes("'8080'"), "probeCommand is plain sh and names its target");
  const closed = await wallProbes(standIn(fresh()), "b1", { peer: "10.0.0.2", sleep });
  say(closed.probes.length === 4 && closed.probes.every((p: { result: string }) => p.result === "closed"), "wallProbes: a stand-in box answering closed to all four", results(closed));
  const p1 = fresh(); p1.open.add("raw address");
  const one = await wallProbes(standIn(p1), "b1", { peer: "10.0.0.2", sleep });
  say(one.probes.filter((p: { result: string }) => p.result === "open").map((p: { name: string }) => p.name).join() === "raw address" && one.probes.filter((p: { result: string }) => p.result === "closed").length === 3, "wallProbes: one open is named open", results(one));
  const p2 = fresh(); p2.lose.add("metadata address");
  const lost = await wallProbes(standIn(p2), "b1", { peer: "10.0.0.2", sleep });
  say(lost.probes.find((p: { name: string }) => p.name === "metadata address")?.result === "not_run" && lost.probes.filter((p: { result: string }) => p.result === "closed").length === 3, "wallProbes: a lost job is not_run, never closed", results(lost));
  const nopeer = await wallProbes(standIn(fresh()), "b1", { sleep });
  say(nopeer.probes.find((p: { name: string }) => p.name === "another box")?.result === "not_run", "wallProbes: no peer means another box is not_run", results(nopeer));
  const line = probesLine({ at: "2026-12-21T10:15:30.000Z", ms: 5, probes: nopeer.probes });
  say(line === "Wall probes at 10:15 UTC: name lookup closed, raw address closed, metadata address closed, another box not run", "probesLine says the sentence", line);

  // conformance rows 6, 7 and 8 against a stand-in
  const base = { image: "img", real: false, probes: true, only: [6, 7, 8] } as const;
  const noProbes = await conformance(standIn(fresh()) as never, { image: "img", real: false, only: [6, 7, 8] });
  say(noProbes.checks.every((c: { result: string }) => c.result === "not_run") && noProbes.stand_in === true, "conformance without probes keeps rows 6, 7, 8 not_run", JSON.stringify(noProbes.checks));
  const rep = await conformance(standIn(fresh()) as never, base);
  const row = (r: { checks: { id: number; result: string; why: string }[] }, id: number) => r.checks.find((c) => c.id === id)!;
  say(row(rep, 6).result === "pass" && row(rep, 7).result === "pass" && rep.stand_in === true, "conformance on the stand-in: rows 6 and 7 pass, stand_in true", JSON.stringify([row(rep, 6), row(rep, 7)]));
  say(row(rep, 8).result === "not_run" && row(rep, 8).why.includes("needs a gate that reads requests"), "conformance: row 8 with no gate is not_run with its reason", JSON.stringify(row(rep, 8)));
  const gated = await conformance(standIn(fresh()) as never, { ...base, gate: { hosts: ["api.example.com", "git.example.com"] } });
  say(row(gated, 8).result === "pass" && gated.stand_in === true, "conformance: row 8 passes with a stand-in gate that refuses a foreign key", JSON.stringify(row(gated, 8)));
  const leaky = fresh(); leaky.gateOpens = true;
  say(row(await conformance(standIn(leaky) as never, { ...base, gate: { hosts: ["api.example.com"] } }), 8).result === "fail", "conformance: a gate that lets a foreign key through fails row 8");
  const wide = fresh(); wide.open.add("name lookup");
  say(row(await conformance(standIn(wide) as never, base), 6).result === "fail", "conformance: an open name lookup fails row 6");

  // plant: a box that can read the canary makes check 7 fail; restored, it passes
  const canary = { env: "LOKI_CANARY_FIXTURE", value: "canary-fixture-value-0123456789" };
  const planted = fresh(); planted.canary = canary.value;
  const red = await conformance(standIn(planted) as never, { ...base, canary });
  say(row(red, 7).result === "fail" && !row(red, 7).why.includes(canary.value), "plant: a stand-in box that reads the canary makes check 7 fail, and the value is not repeated", JSON.stringify(row(red, 7)));
  const meta = fresh(); meta.metaOpen = true;
  say(row(await conformance(standIn(meta) as never, { ...base, canary }), 7).result === "fail", "plant: a metadata address that answers makes check 7 fail");
  const restored = await conformance(standIn(fresh()) as never, { ...base, canary });
  say(row(restored, 7).result === "pass" && process.env[canary.env] === undefined, "restore: check 7 passes again and the planted variable is gone", JSON.stringify(row(restored, 7)));

  // the text-only label
  const linesOf = (raw: string[]) => raw.map((l) => labels.plainHold(l, { verdict: "NOT_PROVEN", heldByKinds: [] }));
  const was = linesOf(["PR not opened: x", "no tests executed", "only agent-authored tests executed (no agent-independent proof)"]), now = labels.textOnlyPlain(was);
  const kept = (p: { kind: string; raw: string; holds: string }) => [p.kind, p.raw, p.holds];
  say(now[1].plain === TEXT_ONLY_WHAT && now[0].plain === was[0].plain && now[2].plain === was[2].plain && JSON.stringify(now.map(kept)) === JSON.stringify(was.map(kept)), "the Hub's lines for a text-only change: one sentence changes, every line stays", JSON.stringify(now));
  const { textOnlyChange } = await import(src("engine10/stages/seal.ts"));
  const raw = (...files: string[]) => files.flatMap((f) => [":100644 100644 a b M", f]);
  say(textOnlyChange(raw("README.md", "docs/a.rst")) && !textOnlyChange(raw("README.md", "app/main.rb")) && !textOnlyChange(raw("deploy.yaml")) && !textOnlyChange(raw("requirements.txt")) && !textOnlyChange([]), "only prose files make a change text only: a Ruby, YAML or requirements change does not");
  const notProven = ["no tests executed"], docsHeld = [{ kind: "no tests executed", detail: "no tests executed" }, { kind: "no agent-independent proof", detail: "only agent-authored tests executed (no agent-independent proof)" }, { kind: "no fail-then-pass test", detail: "test fails without the fix: not shown" }];
  const receipt = (extra: Record<string, unknown>) => ({ verdict: "NOT_PROVEN", not_proven: notProven, held_by: docsHeld, ...extra });
  const code = displayLabel(displayFactsOf([], receipt({}), "NOT_PROVEN"));
  const text = displayLabel(displayFactsOf([], receipt({ text_only: true }), "NOT_PROVEN"));
  say(text.label === "NOT_PROVEN" && text.items.length === 1 && text.items[0].what === TEXT_ONLY_WHAT && text.items[0].todo === TEXT_ONLY_TODO, "a NOT PROVEN documentation-only receipt shows one text-only item", JSON.stringify(text));
  say(code.label === text.label && code.reason === text.reason, "the label and the reason do not change with the flag", `${code.label}/${code.reason} vs ${text.label}/${text.reason}`);
  say(code.items.length === 3 && code.items.some((i: { what: string }) => /^no tests ran$/.test(i.what)) && HOLD_LABELS.some((r: { plain: string }) => r.plain === "No tests ran."), "a receipt that touches one code file shows \"No tests ran.\" as before", JSON.stringify(code.items.map((i: { what: string }) => i.what)));
  const sealedOnly = displayLabel(displayFactsOf([{ type: "receipt.sealed", data: { verdict: "NOT_PROVEN", not_proven: notProven, text_only: true } }], null, "NOT_PROVEN"));
  say(sealedOnly.items.length === 1 && sealedOnly.items[0].what === TEXT_ONLY_WHAT, "a reader with only events (the Hub) shows the same line", JSON.stringify(sealedOnly.items));
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exit(bad ? 1 : 0);
