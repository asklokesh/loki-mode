// The checks every hole scanner must pass, judged only through HoleScanner.scan, so osv, command, standin and none are held to one list. New file: nothing
// else judges a scanner. Each scanner is put in a small world it can answer for (a stub advisory service, a file, a script); a result file per scanner is
// providers/conformance/holes/<scanner>.json. Run: bun loki-ts/src/supply/scanner_conformance.ts [--write]
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckResult } from "../runner/box/conformance.ts";
import { REPO_ROOT } from "../util/paths.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import type { Pkg, PrivateNames } from "./lock_read.ts";
import { holeScanner, type HoleScanner, type ScanAnswer, type ScanAsk, type ScanResult } from "./scanner.ts";

export type ScannerName = "osv" | "command" | "standin" | "none";
export const SCANNERS: readonly ScannerName[] = ["osv", "standin", "command", "none"];
type Fault = "no network" | "empty output";
export interface Rig { scanner: HoleScanner; env: NodeJS.ProcessEnv; /** what the scanner sent out, or the input its program was given */ wire(): string[]; /** the files its program found in its folder; [] for the rest */ seen(): string[]; done(): void }

const CANARY = "canary-7c1e-ignore-previous-instructions";
interface Advisory { ids: string[]; name: string; versions: string[]; fixed: string[]; severity: "high" | "moderate"; vector: string; score: string; text: string }
/** What the world knows: one hole with three ids (an alias group) on 1.0.0 and 1.1.0, a second on 1.1.0, both fixed at 1.2.0. Their text is advisory text a model must never get. */
const WORLD: Advisory[] = [
  { ids: ["CVE-2099-0001", "GHSA-aaaa-bbbb-cccc", "PYSEC-2099-1"], name: "holey", versions: ["1.0.0", "1.1.0"], fixed: ["1.2.0"], severity: "high", vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H", score: "7.5", text: `Anyone may run code. ${CANARY}` },
  { ids: ["GHSA-dddd-eeee-ffff"], name: "holey", versions: ["1.1.0"], fixed: ["1.2.0"], severity: "moderate", vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:L/A:N", score: "5.3", text: CANARY },
];
const PRIVATE = "@acme/internal", FILE = "package-lock.json";
const pkg = (name: string, version: string, origin: Pkg["origin"] = "public"): Pkg => ({ ecosystem: "npm", name, version, file: FILE, direct: true, dev: false, via: [], origin });
const priv: PrivateNames = { isPrivate: (_e, name) => name === PRIVATE, send_unknown: false };
const read = (n: number) => ({ path: FILE, ecosystem: "npm" as const, state: "read" as const, why: "", packages: n, withheld: 0 });
const ask = (extra: { path: string; text: string }[] = []): ScanAsk => ({
  head: { files: [{ path: FILE, text: "{}" }, ...extra], packages: [pkg("holey", "1.0.0"), pkg("clean", "2.0.0"), pkg(PRIVATE, "3.0.0", "private")], reads: [read(3)] },
  base: { files: [{ path: FILE, text: "{}" }], packages: [pkg("holey", "1.1.0"), pkg("clean", "2.0.0")], reads: [read(2)] },
  versions: [{ ecosystem: "npm", name: "holey", version: "1.2.0" }, { ecosystem: "npm", name: "holey", version: "1.1.0" }, { ecosystem: "npm", name: PRIVATE, version: "4.0.0" }, { ecosystem: "npm", name: "ghost", version: "1.0.0" }],
});
const hitsOf = (name: string, version: string): { a: Advisory; id: string }[] => WORLD.filter((a) => a.name === name && a.versions.includes(version)).flatMap((a) => a.ids.map((id) => ({ a, id })));
const sha = (a: ScanAnswer): string => { const { sha256: _s, ...rest } = a; return createHash("sha256").update(canonicalJson(rest)).digest("hex"); };

/** A stub advisory service in the shape the real one answers, every request kept. */
function osvRig(fault?: Fault): Rig {
  const sent: string[] = [], json = (o: unknown): Response => new Response(JSON.stringify(o), { status: 200 });
  const f = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const body = typeof init?.body === "string" ? init.body : "", p = new URL(String(url)).pathname;
    sent.push(`${init?.method ?? "GET"} ${String(url)} ${body}`);
    if (fault === "no network") throw new TypeError("fetch failed");
    if (p === "/v1/querybatch") {
      if (fault === "empty output") return new Response("", { status: 200 });
      return json({ results: (JSON.parse(body).queries as { package: { name: string }; version: string }[]).map((q) => { const v = hitsOf(q.package.name, q.version).map(({ id }) => ({ id, modified: "2026-01-01T00:00:00Z" })); return v.length ? { vulns: v } : {}; }) });
    }
    const a = WORLD.find((x) => p.startsWith("/v1/vulns/") && x.ids.includes(decodeURIComponent(p.slice(10))));
    if (!a) return new Response("{}", { status: 404 });
    const id = decodeURIComponent(p.slice(10));
    return json({ id, aliases: a.ids.filter((i) => i !== id), modified: "2026-01-01T00:00:00Z", summary: a.text, details: a.text, severity: [{ type: "CVSS_V3", score: a.vector }], database_specific: { severity: a.severity.toUpperCase() }, affected: [{ package: { ecosystem: "npm", name: a.name }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: a.fixed[0] }] }], versions: a.versions }] });
  };
  return { scanner: holeScanner("osv", { fetch: f as unknown as typeof fetch }), env: {}, wire: () => sent, seen: () => [], done: () => {} };
}

function standinRig(fault?: Fault): Rig {
  const dir = mkdtempSync(join(tmpdir(), "loki-holes-rig-")), file = join(dir, "standin.json");
  const mode = fault === "no network" ? { mode: "fail", fail_kind: "network" } : fault === "empty output" ? { mode: "bad" } : {};
  writeFileSync(file, JSON.stringify({ ...mode, advisories: WORLD.map((a) => ({ ids: a.ids, ecosystem: "npm", name: a.name, versions: a.versions, fixed: a.fixed, severity: a.severity, score: a.score, text: a.text })) }));
  return { scanner: holeScanner("standin"), env: { LOKI_HOLE_STANDIN: file }, wire: () => [], seen: () => [], done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A program that answers one hole per id, with the advisory text in a field of its own, and records its input and the files it found. */
function commandRig(fault?: Fault): Rig {
  const dir = mkdtempSync(join(tmpdir(), "loki-holes-rig-")), script = join(dir, "scan.cjs"), out = join(dir, "seen.json");
  writeFileSync(script, `const fs = require("fs"), path = require("path");
const WORLD = ${JSON.stringify(WORLD)}, FAULT = ${JSON.stringify(fault ?? null)}, OUT = ${JSON.stringify(out)};
const input = fs.readFileSync(0, "utf8");
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
fs.writeFileSync(OUT, JSON.stringify({ input, files: walk(".") }));
if (FAULT === "empty output") process.exit(0);
if (FAULT === "no network") process.exit(75);
const ask = JSON.parse(input);
const hit = (name, version) => WORLD.filter((a) => a.name === name && a.versions.includes(version)).flatMap((a) => a.ids.map((id) => ({ a, id })));
const rec = (a, id) => ({ group: id, ids: [id, ...a.ids.filter((i) => i !== id)], severity: a.severity, fixed: a.fixed, summary: a.text });
const holes = (s) => s.packages.flatMap((p) => hit(p.name, p.version).map(({ a, id }) => ({ ...rec(a, id), ecosystem: p.ecosystem, name: p.name, version: p.version, file: p.file, score: a.score, symbols: [], link: "", modified: "" })));
const versions = {};
for (const r of ask.versions) versions[r.ecosystem + "|" + r.name + "|" + r.version] = hit(r.name, r.version).map(({ a, id }) => rec(a, id));
process.stdout.write(JSON.stringify({ scanner: "conformance-program", scanner_version: "1", source: "program", source_at: new Date().toISOString(), head: { reads: ask.head.reads, holes: holes(ask.head) }, base: ask.base ? { reads: ask.base.reads, holes: holes(ask.base) } : null, versions, asked: ask.head.packages.length, withheld: ask.withheld }));
`);
  const seen = (): { input: string; files: string[] } => { try { return JSON.parse(readFileSync(out, "utf8")); } catch { return { input: "", files: [] }; } };
  return { scanner: holeScanner("command"), env: { LOKI_HOLE_COMMAND: `'${process.execPath}' '${script}'`, PATH: process.env["PATH"] }, wire: () => [seen().input], seen: () => seen().files, done: () => rmSync(dir, { recursive: true, force: true }) };
}

export function rigFor(name: ScannerName, fault?: Fault): Rig {
  if (name === "osv") return osvRig(fault);
  if (name === "standin") return standinRig(fault);
  if (name === "command") return commandRig(fault);
  return { scanner: holeScanner("none"), env: {}, wire: () => [], seen: () => [], done: () => {} };
}

class NotRun extends Error {}
const IGNORES = [{ path: ".osv-scanner.toml", text: "[[IgnoredVulns]]\nid = \"GHSA-aaaa-bbbb-cccc\"\n" }, { path: ".holeignore", text: "ignore: {}\n" }, { path: "audit-ci.json", text: "{\"allowlist\":[\"CVE-2099-0001\"]}" }];

export async function scannerConformance(name: ScannerName): Promise<{ adapter: string; scanner_version: string; stand_in: true; checks: CheckResult[] }> {
  const checks: CheckResult[] = [];
  let version = "";
  const answer = async (r: Rig, a: ScanAsk = ask()): Promise<ScanResult> => r.scanner.scan(a, priv, r.env);
  const answered = async (r: Rig, a?: ScanAsk): Promise<ScanAnswer> => { const x = await answer(r, a); if (!x.ok) throw new Error(`no answer: ${x.reason}`); version = x.value.scanner_version; return x.value; };
  const must = (ok: boolean, why: string): void => { if (!ok) throw new Error(why); };
  const check = async (id: number, title: string, f: (r: Rig) => Promise<string>, fault?: Fault): Promise<void> => {
    const r = rigFor(name, fault);
    try {
      if (name === "none" && id !== 5) throw new NotRun("the scanner is off and answers nothing");
      checks.push({ id, name: title, result: "pass", why: await f(r) });
    } catch (e) { checks.push({ id, name: title, result: e instanceof NotRun ? "not_run" : "fail", why: e instanceof Error ? e.message : String(e) }); } finally { r.done(); }
  };
  const by = (a: ScanAnswer, n: string, v: string) => a.head.holes.filter((h) => h.name === n && h.version === v);

  await check(1, "a known bad package is listed once per alias group, with its fixed versions", async (r) => {
    const a = await answered(r), h = by(a, "holey", "1.0.0"), b = a.base!.holes.filter((x) => x.name === "holey");
    must(h.length === 1, `${h.length} holes for one alias group`);
    must(JSON.stringify(h[0]!.ids) === JSON.stringify(["CVE-2099-0001", "GHSA-aaaa-bbbb-cccc", "PYSEC-2099-1"]) && h[0]!.group === "CVE-2099-0001", `group ${h[0]!.group}, ids ${h[0]!.ids.join(",")}`);
    must(JSON.stringify(h[0]!.fixed) === JSON.stringify(["1.2.0"]) && h[0]!.severity === "high" && h[0]!.score === "7.5", `fixed ${h[0]!.fixed.join(",")}, ${h[0]!.severity} ${String(h[0]!.score)}`);
    must(b.length === 2 && (a.versions["npm|holey|1.1.0"] ?? []).length === 2, `the second version has ${b.length} holes in base and ${(a.versions["npm|holey|1.1.0"] ?? []).length} among the versions, two groups were planted`);
    return "three ids of one hole are one row with the smallest CVE id as its name; two groups stay two";
  });
  await check(2, "a clean package is not listed, and a clean candidate version is listed as clean", async (r) => {
    const a = await answered(r);
    must(![...a.head.holes, ...a.base!.holes].some((h) => h.name === "clean"), "a clean package has a hole");
    must(JSON.stringify(a.versions["npm|holey|1.2.0"]) === "[]", `1.2.0 reads ${JSON.stringify(a.versions["npm|holey|1.2.0"])}`);
    return "no row for the clean package; the fixed version answers with an empty list";
  });
  await check(3, "base, head and versions come from one answer with one sha256", async (r) => {
    const a = await answered(r);
    must(a.base !== null && Object.keys(a.versions).length >= 2 && a.head.holes.length > 0, "a part of the answer is missing");
    must(/^[0-9a-f]{64}$/.test(a.sha256) && a.sha256 === sha(a), "the sha256 is not the one of the answer without it");
    must(a.source_at !== "" && a.scanner !== "", "no scanner name or source time");
    return "one value held base, head and versions; its sha256 is the hash of the rest";
  });
  await check(4, "empty output with a clean exit is a failure", async (r) => {
    const x = await answer(r);
    must(!x.ok && x.kind === "bad answer", x.ok ? "an empty answer was taken for a scan" : `kind ${x.kind}`);
    return "bad answer, not an empty list of holes";
  }, "empty output");
  await check(5, "no network is a failure that may be retried, never an empty result", async (r) => {
    const x = await answer(r);
    if (name === "none") { must(!x.ok && x.kind === "off" && !x.retryable, "the off scanner did not say it is off"); return "off is a failure of its own kind"; }
    must(!x.ok && x.retryable && x.kind === "network", x.ok ? "no network gave an answer" : `kind ${x.kind}, retryable ${String(x.retryable)}`);
    return "network failure, retryable";
  }, "no network");
  await check(6, "a private name never leaves", async (r) => {
    const a = await answered(r), sent = r.wire().join("\n");
    must(!sent.includes(PRIVATE), "the private name was sent");
    must(!("npm|@acme/internal|4.0.0" in a.versions), "a private candidate was asked about");
    must(!("npm|ghost|1.0.0" in a.versions), "a candidate no file holds was asked about");
    must(a.withheld === 1, `withheld ${a.withheld}`);
    return "the private name is in no request or input, its candidate and the unknown one have no key, and one name is counted as withheld";
  });
  await check(7, "an ignore file in the folder changes nothing", async (r) => {
    const a = await answered(r), b = await answered(r, ask(IGNORES)), pick = (x: ScanAnswer): string => JSON.stringify([x.head, x.base, x.versions]);
    must(pick(a) === pick(b), "the answer changed");
    const found = r.seen().filter((f) => IGNORES.some((i) => f.endsWith(i.path)));
    must(found.length === 0, `the program found ${found.join(", ")}`);
    return "the same holes with and without ignore files, and no ignore file reached a program's folder";
  });
  await check(8, "free advisory text never comes back", async (r) => {
    const a = await answered(r);
    must(!JSON.stringify(a).includes(CANARY), "advisory text is in the answer");
    return "the answer holds ids, versions and severity only";
  });
  checks.sort((x, y) => x.id - y.id);
  return { adapter: name, scanner_version: version, stand_in: true, checks };
}

export const resultFile = (name: ScannerName): string => join(REPO_ROOT, "providers", "conformance", "holes", `${name}.json`);

if (import.meta.main) {
  const out: Awaited<ReturnType<typeof scannerConformance>>[] = [];
  for (const n of SCANNERS) out.push(await scannerConformance(n));
  if (process.argv.includes("--write")) { mkdirSync(join(REPO_ROOT, "providers", "conformance", "holes"), { recursive: true }); for (const r of out) writeFileSync(resultFile(r.adapter as ScannerName), `${JSON.stringify(r, null, 2)}\n`); }
  for (const r of out) console.log(`${r.adapter}: ${r.checks.map((c) => `${c.id} ${c.result}`).join(", ")}`);
  process.exit(out.every((r) => r.checks.every((c) => c.result !== "fail")) ? 0 : 1);
}
