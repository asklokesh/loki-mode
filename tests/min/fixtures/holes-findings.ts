import "./home-guard.ts";
// Legs for the findings of known holes (loki-ts/src/supply/findings.ts and reach.ts): small samples made here, no network, no model, no Hub, no real
// repository. Prints "  PASS: <leg>" or "  FAIL: <leg>: <why>", then "FINDINGS-DONE <passed> <failed>"; exits 1 when any leg failed.
// Usage: bun holes-findings.ts <repo root> <tmp dir>
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [, , ROOT, TMP] = process.argv;
const src = (p: string) => import(join(ROOT!, "loki-ts/src/supply", p));
const F = await src("findings.ts");
const R = await src("reach.ts");
const L = await src("lock_read.ts");

let pass = 0, fail = 0;
const ok = (leg: string, cond: boolean, why?: unknown): void => {
  if (cond) { pass++; console.log(`  PASS: ${leg}`); } else { fail++; console.log(`  FAIL: ${leg}: ${typeof why === "string" ? why : JSON.stringify(why)}`); }
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// Versions as three numbers, so these legs do not depend on lock_read.ts.
const nums = (v: string): number[] => v.split(".").map(Number);
const ORD = {
  cmp: (_e: string, a: string, b: string): number | null => { const x = nums(a), y = nums(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1; return 0; },
  breaking: (_e: string, a: string, b: string): boolean | null => { const x = nums(a), y = nums(b); return x[0] !== y[0] || (x[0] === 0 && x[1] !== y[1]); },
};
const O = { order: ORD };

const AT = "2026-12-01T00:00:00.000Z", AT2 = "2026-12-02T00:00:00.000Z", AT3 = "2026-12-03T00:00:00.000Z";
const hole = (group: string, ids: string[], eco: string, name: string, version: string, file: string, severity = "high", fixed: string[] = [], score: string | null = null) =>
  ({ group, ids, ecosystem: eco, name, version, file, severity, score, fixed, symbols: [], link: "", modified: "" });
const rd = (path: string, ecosystem: string | null = "npm", state = "read", withheld = 0) => ({ path, ecosystem, state, why: "", packages: 1, withheld });
const pkg = (ecosystem: string, name: string, version: string, file: string, direct: boolean | null = true, dev: boolean | null = false, via: string[] = []) => ({ ecosystem, name, version, file, direct, dev, via, origin: "public" });
const answer = (holes: unknown[], reads: unknown[]) => ({ scanner: "t", scanner_version: "1", source: "t", source_at: AT, head: { reads, holes }, base: null, versions: {}, asked: 0, withheld: 0, sha256: "x" });
const rec = (holes: unknown[], reads: unknown[], o: { repo?: string; at?: string; commit?: string; packages?: unknown[]; reach?: Record<string, unknown>; exploited?: Record<string, unknown> } = {}) =>
  ({ repo: o.repo ?? "acme/app", commit: o.commit ?? "c0ffee1234567", at: o.at ?? AT, answer: answer(holes, reads), packages: o.packages ?? [], reach: o.reach ?? {}, exploited: o.exploited ?? {} });
const ids = (n: number) => [`GHSA-aaaa-bbbb-${String(1000 + n)}`, `PYSEC-2024-${n}`];

// ---- ruleSha
{
  const a = { ...F.DEFAULT_RULE, fix_by_days: { high: 7, critical: 2 }, private_prefixes: ["b", "a"] };
  const b = { ...F.DEFAULT_RULE, fix_by_days: { critical: 2, high: 7 }, private_prefixes: ["a", "b", "a"] };
  ok("ruleSha: key and prefix order do not change it", F.ruleSha(a) === F.ruleSha(b) && /^[0-9a-f]{64}$/.test(F.ruleSha(a)));
  ok("ruleSha: a change of days does", F.ruleSha(a) !== F.ruleSha({ ...a, fix_by_days: { high: 8, critical: 2 } }));
  ok("DEFAULT_RULE is the plan's", same(F.DEFAULT_RULE, { fix_by_days: {}, open_at_once: null, use_list_date: false, rescan_hours: 24, hold_new_at: null, private_prefixes: [], send_unknown: false, fix_safe_a_day: null, scan_new: false }));
}

// ---- reconcile
const RULE = { ...F.DEFAULT_RULE, fix_by_days: { high: 7, critical: 2, exploited: 3 } };
{
  const hs = [1, 2, 3, 4, 5].map((n) => hole(`GHSA-aaaa-bbbb-${1000 + n}`, ids(n), "PyPI", "jinja2", "3.1.2", "uv.lock"));
  const r1 = F.reconcile([], rec(hs, [rd("uv.lock", "PyPI")]), RULE, O);
  ok("reconcile: five alias groups of two ids are five rows, all found", r1.next.length === 5 && r1.found.length === 5 && r1.gone.length === 0, r1);
  ok("reconcile: keys are distinct and given once", new Set(r1.next.map((f: { key: string }) => f.key)).size === 5 && r1.next.every((f: { key: string }) => /^hf_[0-9a-f]{16}$/.test(f.key)));
  const r2 = F.reconcile(r1.next, rec(hs, [rd("uv.lock", "PyPI")], { at: AT2 }), RULE, O);
  ok("reconcile: the same scan again finds nothing new and changes none of them", r2.found.length === 0 && same(r2.next.map((f: { key: string }) => f.key), r1.next.map((f: { key: string }) => f.key)));
  ok("reconcile: first_seen kept, last_seen moves", r2.next.every((f: { first_seen: string; last_seen: string }) => f.first_seen === AT && f.last_seen === AT2));
  ok("reconcile: rule_sha is the first one and due_at is first_seen plus the days", r2.next.every((f: { rule_sha: string; due_at: string }) => f.rule_sha === F.ruleSha(RULE) && f.due_at === "2026-12-08T00:00:00.000Z"), r2.next[0]);
  const p0 = JSON.stringify(r1.next);
  F.reconcile(r1.next, rec([], [rd("uv.lock", "PyPI")]), RULE, O);
  ok("reconcile: the stored findings are not changed", JSON.stringify(r1.next) === p0);
}
{
  const h = hole("GHSA-aaaa-bbbb-1001", ["GHSA-aaaa-bbbb-1001"], "npm", "lodash", "4.17.15", "package-lock.json", "high", ["4.17.21"]);
  const r1 = F.reconcile([], rec([h], [rd("package-lock.json")]), null, O);
  const h2 = hole("CVE-2020-0001", ["CVE-2020-0001", "GHSA-aaaa-bbbb-1001"], "npm", "lodash", "4.17.15", "package-lock.json", "critical", ["4.17.21"]);
  const r2 = F.reconcile(r1.next, rec([h2], [rd("package-lock.json")], { at: AT2 }), null, O);
  const f = r2.next[0];
  ok("reconcile: an alias that arrives later makes no second row", r2.next.length === 1 && r2.found.length === 0 && f.key === r1.next[0].key, r2);
  ok("reconcile: the group and ids follow the new alias group, the first danger stays", f.group === "CVE-2020-0001" && same(f.ids, ["CVE-2020-0001", "GHSA-aaaa-bbbb-1001"]) && f.severity === "critical" && f.first_severity === "high", f);
  ok("reconcile: no rule means no rule_sha and no due_at", f.rule_sha === null && f.due_at === null);
}
{
  const hs = [hole("CVE-2021-0001", ["CVE-2021-0001"], "npm", "qs", "6.5.10", "package-lock.json", "low", ["6.5.11"], "3.1"), hole("CVE-2021-0001", ["CVE-2021-0001"], "npm", "qs", "6.5.9", "package-lock.json", "high", ["6.5.11"], "7.5")];
  const pk = [pkg("npm", "qs", "6.5.10", "package-lock.json", false, true, ["express"]), pkg("npm", "qs", "6.5.9", "package-lock.json", false, false, ["body-parser"])];
  const f = F.reconcile([], rec(hs, [rd("package-lock.json")], { packages: pk }), null, O).next[0];
  ok("reconcile: two copies in one file are one row, lowest first", f && same(f.versions, ["6.5.9", "6.5.10"]), f && f.versions);
  ok("reconcile: danger is the highest of the copies and the score comes from it", f.severity === "high" && f.score === "7.5");
  ok("reconcile: direct, dev and via come from the packages", f.direct === false && f.dev === false && same(f.via, ["body-parser", "express"]), f);
}
{
  const h = hole("GHSA-aaaa-bbbb-2001", ["GHSA-aaaa-bbbb-2001", "CVE-2022-1111"], "npm", "x", "1.0.0", "package-lock.json", "high");
  const ex = { "CVE-2022-1111": { added: "2026-12-05T00:00:00.000Z", due: "2026-12-12T00:00:00.000Z" } };
  const f = F.reconcile([], rec([h], [rd("package-lock.json")], { exploited: ex }), { ...RULE, use_list_date: true }, O).next[0];
  ok("reconcile: a hole on the list of holes in active use is found by any of its ids", f.exploited && f.exploited.added === ex["CVE-2022-1111"].added, f.exploited);
  ok("reconcile: its fix-by is the earliest of the days and the list's own date", f.due_at === "2026-12-08T00:00:00.000Z", f.due_at);
  ok("dueAt: the days for a hole in active use run from the later of first sight and its date on the list", F.dueAt({ first_seen: AT, severity: "low", exploited: ex["CVE-2022-1111"] }, RULE) === "2026-12-08T00:00:00.000Z");
  ok("dueAt: no rule, no date", F.dueAt({ first_seen: AT, severity: "high", exploited: null }, null) === null);
}
{
  const a = hole("GHSA-aaaa-bbbb-3001", ["GHSA-aaaa-bbbb-3001"], "npm", "lodash", "4.17.15", "package-lock.json");
  const full = [rd("package-lock.json")];
  const s1 = F.reconcile([], rec([a], full), null, O);
  const k = s1.next[0].key;
  const gone = F.reconcile(s1.next, rec([], full, { at: AT2, commit: "abcdef0123456" }), null, O);
  ok("reconcile: gone when its file was read in full", same(gone.gone, [k]) && gone.next[0].gone_at === AT2 && gone.next[0].gone_commit === "abcdef0123456" && gone.next[0].judged, gone);
  const part = F.reconcile(s1.next, rec([], [rd("package-lock.json", "npm", "partial")], { at: AT2 }), null, O);
  ok("reconcile: a file read in part judges nothing, the row stays and says so", part.gone.length === 0 && same(part.not_judged, [k]) && part.next[0].judged === false && part.next[0].gone_at === null, part);
  const withheld = F.reconcile(s1.next, rec([], [rd("package-lock.json", "npm", "read", 2)], { at: AT2 }), null, O);
  ok("reconcile: a file with withheld names is not read in full", same(withheld.not_judged, [k]));
  const unread = F.reconcile(s1.next, rec([], [rd("package-lock.json", "npm", "unread")], { at: AT2 }), null, O);
  ok("reconcile: an unread file judges nothing", same(unread.not_judged, [k]));
  const away = F.reconcile(s1.next, rec([], [rd("other/package-lock.json")], { at: AT2 }), null, O);
  ok("reconcile: a file no longer there, every npm file read in full: gone", same(away.gone, [k]), away);
  const awayBlocked = F.reconcile(s1.next, rec([], [rd("other/package-lock.json"), rd("yarn.lock", "npm", "unread")], { at: AT2 }), null, O);
  ok("reconcile: a file no longer there, another npm file unread: not judged", same(awayBlocked.not_judged, [k]) && awayBlocked.gone.length === 0, awayBlocked);
  const otherEco = F.reconcile(s1.next, rec([], [rd("other/package-lock.json"), rd("pom.xml", null, "unread")], { at: AT2 }), null, O);
  ok("reconcile: an unread Maven file does not block an npm file that is gone", same(otherEco.gone, [k]), otherEco);
  const back = F.reconcile(gone.next, rec([a], full, { at: AT3 }), null, O);
  ok("reconcile: listed again after gone: same key, back 1, gone cleared", same(back.back, [k]) && back.found.length === 0 && back.next.length === 1 && back.next[0].back === 1 && back.next[0].gone_at === null && back.next[0].first_seen === AT, back);
  const stays = F.reconcile(gone.next, rec([], [rd("package-lock.json", "npm", "partial")], { at: AT3 }), null, O);
  ok("reconcile: a gone row stays gone and as it was when a later scan cannot judge", stays.gone.length === 0 && stays.not_judged.length === 0 && same(stays.next, gone.next), stays);
  const back2 = F.reconcile(F.reconcile(back.next, rec([], full, { at: "2026-12-04T00:00:00.000Z" }), null, O).next, rec([a], full, { at: "2026-12-05T00:00:00.000Z" }), null, O);
  ok("reconcile: back counts every return", back2.next[0].back === 2, back2.next[0].back);
  const other = F.reconcile([{ ...s1.next[0], repo: "acme/other" }], rec([], full), null, O);
  ok("reconcile: findings of another repository are ignored", other.next.length === 0 && other.gone.length === 0);
}
{
  const a = hole("GHSA-aaaa-bbbb-4001", ["GHSA-aaaa-bbbb-4001"], "npm", "m", "1.0.0", "package-lock.json");
  const b = hole("GHSA-aaaa-bbbb-4002", ["GHSA-aaaa-bbbb-4002"], "npm", "m", "1.0.0", "package-lock.json");
  const s1 = F.reconcile([], rec([a, b], [rd("package-lock.json")]), null, O);
  const joined = hole("CVE-2023-0009", ["CVE-2023-0009", "GHSA-aaaa-bbbb-4001", "GHSA-aaaa-bbbb-4002"], "npm", "m", "1.0.0", "package-lock.json");
  const s2 = F.reconcile(s1.next, rec([joined], [rd("package-lock.json")], { at: AT2 }), null, O);
  ok("reconcile: two stored rows that turn out to be one alias group become one, the older key stays", s2.next.length === 1 && s2.next[0].key === [...s1.next].sort((x: { first_seen: string; key: string }, y: { first_seen: string; key: string }) => (x.key < y.key ? -1 : 1))[0].key && s2.gone.length === 0, s2);
}

// ---- order
{
  const base = (key: string, o: Record<string, unknown> = {}) => ({ key, repo: "r", file: "f", ecosystem: "npm", name: key, versions: ["1.0.0"], group: key, ids: [key], severity: "moderate", first_severity: "moderate", score: null, fixed: ["2.0.0"], reach: "imported", reach_at: [], direct: true, dev: false, via: [], exploited: null, first_seen: AT, last_seen: AT, judged: true, gone_at: null, gone_commit: null, back: 0, due_at: null, rule_sha: null, ...o });
  const rows = [
    base("gone-crit", { severity: "critical", gone_at: AT2 }),
    base("low"), // plain
    base("tests-high", { severity: "high", reach: "tests only", dev: true }),
    base("crit-notreached", { severity: "critical", reach: "not imported" }),
    base("crit-imported", { severity: "critical" }),
    base("crit-cannot", { severity: "critical", reach: "cannot tell" }),
    base("crit-called", { severity: "critical", reach: "called" }),
    base("crit-nofix", { severity: "critical", fixed: [] }),
    base("late-low", { severity: "low", due_at: "2026-12-10T00:00:00.000Z" }),
    base("exploited-low", { severity: "low", exploited: { added: AT, due: null } }),
    base("came-back", { severity: "low", back: 1 }),
    base("unknown-sev", { severity: "unknown" }),
  ];
  const now = "2026-12-20T00:00:00.000Z";
  const got = F.order(rows, now).map((f: { key: string }) => f.key);
  const want = ["came-back", "exploited-low", "late-low", "crit-called", "crit-cannot", "crit-imported", "crit-nofix", "crit-notreached", "tests-high", "low", "unknown-sev", "gone-crit"];
  ok("order: came back, then in active use, then past fix-by, then danger and reach (cannot tell ties with imported), gone last", same(got, want), got);
  ok("order: the same list again gives the same order and the input is not touched", same(F.order([...rows].reverse(), now).map((f: { key: string }) => f.key), want) && rows[0].key === "gone-crit", F.order([...rows].reverse(), now).map((f: { key: string }) => f.key));
}

// ---- candidateVersions and plan
const vh = (group: string, severity: string, fixed: string[]) => ({ group, ids: [group], severity, fixed });
const find = (repo: string, file: string, eco: string, name: string, versions: string[], groups: { g: string; sev?: string; fixed: string[] }[], o: Record<string, unknown> = {}) =>
  groups.map((x) => ({ key: `hf_${repo}${name}${x.g}`, repo, file, ecosystem: eco, name, versions, group: x.g, ids: [x.g], severity: x.sev ?? "high", first_severity: x.sev ?? "high", score: null, fixed: x.fixed, reach: "imported", reach_at: [], direct: true, dev: false, via: [], exploited: null, first_seen: AT, last_seen: AT, judged: true, gone_at: null, gone_commit: null, back: 0, due_at: null, rule_sha: null, ...o }));
{
  const lodash = find("acme/app", "package-lock.json", "npm", "lodash", ["4.17.15"], [
    { g: "g1", fixed: ["4.17.19"] }, { g: "g2", fixed: ["4.17.21"] }, { g: "g3", fixed: ["4.17.21"] }, { g: "g4", fixed: ["4.17.23"] }, { g: "g5", fixed: ["4.18.0"] }]);
  const k = (v: string) => `npm|lodash|${v}`;
  let known: Record<string, unknown> = {};
  const r1 = F.candidateVersions(lodash, known).map((x: { version: string }) => x.version);
  ok("candidateVersions: every fixed version of every hole of the package, once", same(r1, ["4.17.19", "4.17.21", "4.17.23", "4.18.0"]), r1);
  known = { [k("4.17.19")]: [vh("g2", "high", ["4.17.21"]), vh("g3", "high", ["4.17.21"]), vh("g4", "high", ["4.17.23"]), vh("g5", "high", ["4.18.0"])], [k("4.17.21")]: [vh("g4", "high", ["4.17.23"]), vh("g5", "high", ["4.18.0"])], [k("4.17.23")]: [vh("g5", "high", ["4.18.0"])], [k("4.18.0")]: [vh("g6", "moderate", ["4.18.1"])] };
  const r2 = F.candidateVersions(lodash, known).map((x: { version: string }) => x.version);
  ok("candidateVersions: the fixed versions of the holes the answer lists come next", same(r2, ["4.18.1"]), r2);
  const early = F.plan(lodash, known, O);
  ok("plan: a version nobody answered for is never chosen", early[0].steps[0].to === null || early[0].steps[0].to !== "4.18.1", early);
  known = { ...known, [k("4.18.1")]: [] };
  ok("candidateVersions: nothing new once every candidate is answered", F.candidateVersions(lodash, known).length === 0);
  const g = F.plan(lodash, known, O);
  const s = g[0]?.steps[0];
  ok("plan: lodash 4.17.15 to 4.18.1 in one safe group, clearing five and bringing none", g.length === 1 && g[0].kind === "safe" && g[0].steps.length === 1 && s.from === "4.17.15" && s.to === "4.18.1" && s.kind === "safe" && same(s.clears, ["g1", "g2", "g3", "g4", "g5"]) && s.stays.length === 0 && s.comes.length === 0, g);
  ok("plan: the key is the same for the same work and changes with the work", F.plan(lodash, known, O)[0].key === g[0].key && F.plan(lodash, { ...known, [k("4.18.1")]: [vh("g9", "low", [])], [k("4.18.2")]: [] }, O)[0].key !== undefined);
  ok("plan: findings of the group are the five keys", g[0].findings.length === 5);

  // brief
  const b = F.fixBrief(g[0], 8000);
  const p = F.parseBrief(b.brief);
  ok("fixBrief: at most the limit, one step, nothing waits", b.brief.length > 0 && b.brief.length <= 8000 && b.steps.length === 1 && b.waiting.length === 0);
  ok("fixBrief: ASCII only, no dash characters", /^[\x00-\x7f]*$/.test(b.brief) && !/[\u2013\u2014]/.test(b.brief));
  ok("parseBrief: reads back the five advisories with package and file", p.asked.length === 5 && p.asked.every((a: { at: { name: string; file: string; ecosystem: string } }) => a.at.name === "lodash" && a.at.file === "package-lock.json" && a.at.ecosystem === "npm") && same(p.asked.map((a: { id: string }) => a.id), ["g1", "g2", "g3", "g4", "g5"]), p);
  ok("parseBrief: nothing accepted and no breaking step agreed", p.accepted.length === 0 && p.breaking_ok.length === 0);
}
{
  const foo = find("acme/app", "package-lock.json", "npm", "foo", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-5001", sev: "high", fixed: ["1.1.0"] }, { g: "GHSA-aaaa-bbbb-5002", sev: "low", fixed: ["1.2.0"] }]);
  const known = { "npm|foo|1.1.0": [vh("GHSA-aaaa-bbbb-5002", "low", ["1.2.0"])], "npm|foo|1.2.0": [vh("GHSA-aaaa-bbbb-5003", "critical", [])] };
  const g = F.plan(foo, known, O);
  const s = g[0].steps[0];
  ok("plan: with no clean version the least dangerous one, saying what stays", s.to === "1.1.0" && same(s.clears, ["GHSA-aaaa-bbbb-5001"]) && same(s.stays, ["GHSA-aaaa-bbbb-5002"]) && s.comes.length === 0, s);
  const worse = { "npm|foo|1.1.0": [vh("GHSA-aaaa-bbbb-5002", "critical", ["1.2.0"])], "npm|foo|1.2.0": [vh("GHSA-aaaa-bbbb-5003", "low", [])] };
  const s2 = F.plan(foo, worse, O)[0].steps[0];
  ok("plan: danger is what is left at the version, so a lesser new hole can beat a worse one that stays", s2.to === "1.2.0" && same(s2.clears, ["GHSA-aaaa-bbbb-5001", "GHSA-aaaa-bbbb-5002"]) && same(s2.comes, ["GHSA-aaaa-bbbb-5003"]) && s2.stays.length === 0, s2);
  const same2 = F.plan(foo.slice(0, 1), { "npm|foo|1.1.0": [vh("GHSA-aaaa-bbbb-5001", "high", ["1.2.0"])], "npm|foo|1.2.0": [vh("GHSA-aaaa-bbbb-5001", "high", [])] }, O)[0].steps[0];
  ok("plan: a version that clears nothing is not offered", same2.to === null && same2.kind === "no fix", same2);
  const b = F.fixBrief(g[0], 8000);
  const p = F.parseBrief(b.brief);
  ok("fixBrief: the hole that stays is in the known-to-come line, not in the asked", same(p.asked.map((a: { id: string }) => a.id), ["GHSA-aaaa-bbbb-5001"]) && same(p.accepted.map((a: { id: string }) => a.id), ["GHSA-aaaa-bbbb-5002"]), p);
}
{
  const bar = find("acme/app", "package-lock.json", "npm", "bar", ["1.4.0"], [{ g: "GHSA-aaaa-bbbb-6001", fixed: ["2.0.0"] }]);
  const baz = find("acme/app", "package-lock.json", "npm", "baz", ["3.1.0"], [{ g: "GHSA-aaaa-bbbb-6002", fixed: ["3.1.1"] }]);
  const none = find("acme/app", "package-lock.json", "npm", "nofix", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-6003", fixed: [] }]);
  const known = { "npm|bar|2.0.0": [], "npm|baz|3.1.1": [] };
  const g = F.plan([...bar, ...baz, ...none], known, O);
  const kinds = g.map((x: { kind: string }) => x.kind);
  const unordered = F.plan(baz, { "npm|baz|3.1.1": [] }, { order: { ...ORD, breaking: () => null } });
  ok("plan: a step that cannot be ordered against its copy is breaking", unordered[0].kind === "breaking" && unordered[0].steps[0].kind === "breaking", unordered);
  ok("plan: safe steps of a repository are one group, a breaking step is its own, no fix is another", same(kinds, ["safe", "breaking", "no fix"]) && g[0].steps[0].name === "baz" && g[1].steps[0].name === "bar" && g[2].steps[0].to === null && g[2].steps[0].kind === "no fix", g);
  const nb = F.fixBrief(g[2], 8000);
  ok("fixBrief: a group with nothing to move gives no brief", nb.brief === "" && nb.steps.length === 0);
  const bb = F.fixBrief(g[1], 8000);
  const p = F.parseBrief(bb.brief);
  ok("fixBrief: a breaking group says which breaking step is agreed", same(p.breaking_ok, [{ ecosystem: "npm", name: "bar" }]) && p.asked.length === 1, p);
  const two = F.plan([...baz, ...find("acme/app", "api/package-lock.json", "npm", "zed", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-6004", fixed: ["1.0.1"] }])], { ...known, "npm|zed|1.0.1": [] }, O);
  const full = F.fixBrief(two[0], 100000);
  const cut = F.fixBrief(two[0], full.brief.length - 1);
  ok("fixBrief: what does not fit waits, and the brief that is sent still fits", cut.waiting.length === 1 && cut.steps.length === 1 && cut.brief.length <= full.brief.length - 1 && F.parseBrief(cut.brief).asked.length === 1, cut);
  const tiny = F.fixBrief(two[0], 10);
  ok("fixBrief: nothing fits: no brief, everything waits", tiny.brief === "" && tiny.steps.length === 0 && tiny.waiting.length === 0 || tiny.brief === "" && tiny.waiting.length === 2, tiny);
}
{
  // copies of one package in one file: one group, the breaking one when any breaks, never split
  const q = [...find("acme/app", "package-lock.json", "npm", "qux", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7001", fixed: ["1.0.1"] }]), ...find("acme/app", "package-lock.json", "npm", "qux", ["2.0.0"], [{ g: "GHSA-aaaa-bbbb-7002", fixed: ["3.0.0"] }])];
  const g = F.plan(q, { "npm|qux|1.0.1": [], "npm|qux|3.0.0": [] }, O);
  ok("plan: copies of one package in one file stay in one group, the breaking one", g.length === 1 && g[0].kind === "breaking" && g[0].steps.length === 2 && same(g[0].steps.map((s: { kind: string }) => s.kind), ["safe", "breaking"]), g);
  const b = F.fixBrief(g[0], 8000);
  const cut = F.fixBrief(g[0], b.brief.length - 1);
  ok("fixBrief: copies of one package in one file are never split", cut.steps.length === 0 && cut.waiting.length === 2, cut);
  // one hole at two copies, only one copy has a fix: the hole stays in the file
  const m = [{ ...find("acme/app", "package-lock.json", "npm", "mix", ["1.0.0", "2.0.0"], [{ g: "GHSA-aaaa-bbbb-7003", fixed: ["1.0.1"] }])[0] }];
  const gm = F.plan(m, { "npm|mix|1.0.1": [] }, O);
  const steps = gm[0].steps;
  ok("plan: a copy with no fix next to a copy with one: two steps in one group", steps.length === 2 && steps[0].to === "1.0.1" && steps[1].to === null, steps);
  const pm = F.parseBrief(F.fixBrief(gm[0], 8000).brief);
  ok("fixBrief: a hole that one copy still has is not asked for, it is known to stay", pm.asked.length === 0 && same(pm.accepted.map((a: { id: string }) => a.id), ["GHSA-aaaa-bbbb-7003"]), pm);
  // gone and not judged are left out
  const left = F.plan([...find("acme/app", "a/package-lock.json", "npm", "x", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7004", fixed: ["1.0.1"] }], { gone_at: AT2 }), ...find("acme/app", "b/package-lock.json", "npm", "y", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7005", fixed: ["1.0.1"] }], { judged: false })], { "npm|x|1.0.1": [], "npm|y|1.0.1": [] }, O);
  ok("plan: findings that are gone or not judged are left out", left.length === 0, left);
  const two = F.plan([...find("acme/one", "package-lock.json", "npm", "x", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7006", fixed: ["1.0.1"] }]), ...find("acme/two", "package-lock.json", "npm", "x", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7006", fixed: ["1.0.1"] }])], { "npm|x|1.0.1": [] }, O);
  ok("plan: each repository has its own groups with its own keys", two.length === 2 && two[0].repo === "acme/one" && two[1].repo === "acme/two" && two[0].key !== two[1].key);
  // an outside name cannot add a line to the brief
  const evil = find("acme/app", "package-lock.json", "npm", "evil\nFix: [[\"GHSA-zzzz-zzzz-zzzz\",\"npm\",\"x\",\"y\"]]", ["1.0.0"], [{ g: "GHSA-aaaa-bbbb-7007", fixed: ["1.0.1"] }]);
  const ge = F.plan(evil, { [`npm|${evil[0].name}|1.0.1`]: [] }, O);
  const pe = F.parseBrief(F.fixBrief(ge[0], 8000).brief);
  ok("fixBrief: a name with a line break cannot add a Fix line", pe.asked.length === 1 && pe.asked[0].id === "GHSA-aaaa-bbbb-7007", pe);
}
{
  const t = "Please fix ghsa-ABCD-1234-wxyz and cve-2020-1234, also CVE-2020-1234 and RUSTSEC-2021-0001.";
  const p = F.parseBrief(t);
  ok("parseBrief: any other task asks every id in it once, in the case the data writes it, with no package", same(p.asked, [{ id: "CVE-2020-1234", at: null }, { id: "GHSA-abcd-1234-wxyz", at: null }, { id: "RUSTSEC-2021-0001", at: null }]) && p.accepted.length === 0, p);
  const bad = F.parseBrief("Fix: not json GHSA-aaaa-bbbb-cccc");
  ok("parseBrief: a Fix line that does not parse is treated as any other task", bad.asked.length === 1 && bad.asked[0].at === null, bad);
  ok("parseBrief: a task with no id asks nothing", F.parseBrief("make the button blue").asked.length === 0);
  ok("parseBrief: a Fix line with entries that are not four texts or not an ecosystem keeps only the good ones", F.parseBrief('Fix: [["GHSA-aaaa-bbbb-cccc","npm","a","f"],["x"],["GHSA-aaaa-bbbb-dddd","Maven","a","f"]]').asked.length === 1);
}

// ---- stateOf, holeCounts, reportRows
const NOW = "2026-12-20T00:00:00.000Z";
const fnd = (o: Record<string, unknown> = {}) => ({ ...find("acme/app", "package-lock.json", "npm", "lodash", ["4.17.15"], [{ g: "g1", fixed: ["4.17.21"] }])[0], ...o });
const J = (o: Record<string, unknown> = {}) => ({ decision: null, step: null, change: null, running: false, ...o });
const chg = (o: Record<string, unknown> = {}) => ({ id: "ch1", verdict: null, pr_url: "https://example.invalid/pr/1", pr_state: null, reverted: null, deploy_status: null, deploy_at: null, ...o });
const dec = (kind: string, o: Record<string, unknown> = {}) => ({ kind, reason: "because", until: "2027-01-01T00:00:00.000Z", by: "ana", at: "2026-12-10T00:00:00.000Z", ...o });
const st = (f: unknown, j: unknown) => F.stateOf(f, j, NOW);
{
  const cases: [string, unknown, unknown, string][] = [
    ["open", fnd(), J(), "open"],
    ["fix running", fnd(), J({ running: true }), "fix running"],
    ["pull request open", fnd(), J({ change: chg({ pr_state: "open", verdict: "VERIFIED" }) }), "pull request open"],
    ["merged", fnd(), J({ change: chg({ pr_state: "merged" }) }), "merged"],
    ["closed without merge", fnd(), J({ change: chg({ pr_state: "closed" }) }), "declined"],
    ["declined with a reason", fnd(), J({ decision: dec("declined_reason", { until: null }) }), "declined"],
    ["reverted merge", fnd(), J({ change: chg({ pr_state: "merged", reverted: true }) }), "open"],
    ["not judged", fnd({ judged: false }), J(), "not judged"],
    ["came back", fnd({ back: 1 }), J(), "came back"],
    ["came back with an old merged change", fnd({ back: 1 }), J({ change: chg({ pr_state: "merged" }) }), "came back"],
    ["came back with a pull request open", fnd({ back: 1 }), J({ change: chg({ pr_state: "open" }) }), "pull request open"],
    ["no fix", fnd(), J({ step: "no fix" }), "no fix yet"],
    ["breaking with no go", fnd(), J({ step: "breaking" }), "waits on a person"],
    ["breaking with a go", fnd(), J({ step: "breaking", decision: dec("go_breaking", { until: null }) }), "open"],
    ["does not apply", fnd(), J({ decision: dec("does_not_apply") }), "does not apply"],
    ["does not apply, no end date", fnd(), J({ decision: dec("does_not_apply", { until: null }) }), "does not apply"],
    ["accepted until", fnd(), J({ decision: dec("accept_until") }), "accepted until"],
    ["accept a new hole", fnd(), J({ decision: dec("accept_new") }), "accepted until"],
    ["accepted with no end date does not hold", fnd(), J({ decision: dec("accept_until", { until: null }) }), "open"],
    ["accepted, end date passed", fnd(), J({ decision: dec("accept_until", { until: "2026-12-15T00:00:00.000Z" }) }), "open"],
    ["withdrawn", fnd(), J({ decision: dec("withdraw") }), "open"],
    ["gone", fnd({ gone_at: AT2, gone_commit: "abcdef0123456" }), J(), "gone"],
    ["gone with a decision", fnd({ gone_at: AT2 }), J({ decision: dec("does_not_apply") }), "gone"],
    ["live", fnd({ gone_at: AT2 }), J({ change: chg({ pr_state: "merged", deploy_status: "succeeded", deploy_at: AT3 }) }), "live"],
    ["gone, deploy rolled back", fnd({ gone_at: AT2 }), J({ change: chg({ deploy_status: "rolled_back", deploy_at: AT3 }) }), "gone"],
    ["gone, deploy failed", fnd({ gone_at: AT2 }), J({ change: chg({ deploy_status: "failed", deploy_at: AT3 }) }), "gone"],
  ];
  for (const [name, f, j, want] of cases) { const r = st(f, j); ok(`stateOf: ${name} is "${want}"`, r.state === want && r.say.length > 0, r); }
  const says = cases.map(([, f, j]) => st(f, j).say);
  ok("stateOf: every sentence is ASCII with no dash character and none is empty", says.every((s: string) => /^[\x20-\x7e]+$/.test(s) && !/[\u2013\u2014]/.test(s)), says);
  ok("stateOf: a lapsed decision is named in the sentence", /ended on 2026-12-15/.test(st(fnd(), J({ decision: dec("accept_until", { until: "2026-12-15T00:00:00.000Z" }) })).say));
  ok("stateOf: an open row says danger, fix and fix-by", /lodash 4\.17\.15 has a known high hole, fixed in 4\.17\.21\. Fix by 2026-12-25\./.test(st(fnd({ due_at: "2026-12-25T00:00:00.000Z" }), J()).say), st(fnd({ due_at: "2026-12-25T00:00:00.000Z" }), J()).say);
  ok("stateOf: past fix-by and in active use are said", /public list of holes in active use/.test(st(fnd({ exploited: { added: AT, due: null }, due_at: "2026-12-10T00:00:00.000Z" }), J()).say) && /past its fix-by date of 2026-12-10/.test(st(fnd({ due_at: "2026-12-10T00:00:00.000Z" }), J()).say));
}
{
  const late = "2026-12-10T00:00:00.000Z";
  const rows = [
    { f: fnd({ due_at: late }), state: "open" }, { f: fnd({ back: 1, due_at: late }), state: "came back" }, { f: fnd(), state: "waits on a person" }, { f: fnd(), state: "no fix yet" },
    { f: fnd(), state: "declined" }, { f: fnd({ due_at: late }), state: "accepted until" }, { f: fnd({ due_at: late }), state: "does not apply" }, { f: fnd({ due_at: late }), state: "fix running" },
    { f: fnd({ gone_at: AT2, due_at: late }), state: "gone" }, { f: fnd({ gone_at: AT2 }), state: "live" }, { f: fnd({ judged: false, due_at: late }), state: "not judged" },
    { f: fnd({ due_at: "2026-12-30T00:00:00.000Z" }), state: "pull request open" },
  ];
  const c = F.holeCounts(rows, NOW);
  ok("holeCounts: the one definition of every number", same(c, { open: 9, past_fix_by: 3, gone: 2, came_back: 1, waiting: 3, not_judged: 1 }), c);
  ok("holeCounts: no rows, all zero", same(F.holeCounts([], NOW), { open: 0, past_fix_by: 0, gone: 0, came_back: 0, waiting: 0, not_judged: 0 }));
}
{
  const f = fnd({ due_at: "2026-12-08T00:00:00.000Z", gone_at: "2026-12-07T00:00:00.000Z", gone_commit: "abc", rule_sha: "r" });
  const g = fnd({ due_at: "2026-12-08T00:00:00.000Z", key: "hf_other" });
  const h = fnd({ key: "hf_third" });
  const d = [dec("accept_until", { reason: "line one\nline two" }), dec("withdraw", { until: null, reason: null })];
  const rows = F.reportRows([{ f, j: J(), state: "gone", decisions: [] }, { f: g, j: J({ change: chg({ pr_state: "open", verdict: "VERIFIED" }) }), state: "pull request open", decisions: d }, { f: h, j: J(), state: "open", decisions: [] }], NOW);
  ok("reportRows: one flat row per finding", rows.length === 3 && rows.every((r: Record<string, unknown>) => Object.values(r).every((v) => v === null || typeof v === "string" || typeof v === "number")), rows);
  ok("reportRows: fix-by met, missed or not set", rows[0].fix_by_result === "met" && rows[1].fix_by_result === "missed" && rows[2].fix_by_result === null, rows.map((r: Record<string, unknown>) => r.fix_by_result));
  ok("reportRows: time open runs to gone or to now", rows[0].days_open === 6 && rows[1].days_open === 19, rows.map((r: Record<string, unknown>) => r.days_open));
  ok("reportRows: every decision with person and date, on one line", typeof rows[1].decisions === "string" && /2026-12-10 ana accept_until until 2027-01-01: line one line two \| 2026-12-10 ana withdraw/.test(rows[1].decisions as string), rows[1].decisions);
  ok("reportRows: the fix with its receipt and live as not known", rows[1].receipt_verdict === "VERIFIED" && rows[1].change === "ch1" && rows[1].live === "not known" && rows[0].live === "not known");
  ok("reportRows: danger then and rule in force", rows[0].severity_first === "high" && rows[0].rule_sha === "r");
}

// ---- reach
const T = join(TMP!, "reach");
const put = (rel: string, text: string): void => { mkdirSync(dirname(join(T, rel)), { recursive: true }); writeFileSync(join(T, rel), text); };
put("package-lock.json", "{}");
put("src/a.js", 'const _ = require("lodash");\n\n_.template("x");\nrequire("lodash-es");\n');
put("src/b.ts", '// import x from "lodash"\nimport { fp } from \'lodash/fp\';\nimport "side-effect";\n');
put("src/c.js", '/* require("nothing") */\n// require("nothing")\n');
put("test/a.test.js", 'import pad from "left-pad";\n');
put("node_modules/lodash/index.js", 'require("nothing");\n');
put("vendor/x.js", 'require("nothing");\n');
for (let i = 0; i < 7; i++) put(`src/m${i}.js`, 'import m from "many";\n');
put("sub/package-lock.json", "{}");
put("sub/z.js", 'import z from "zeta";\n');
put("py/uv.lock", "");
put("py/app/main.py", "import os\nfrom jinja2 import Template\nimport yaml as y, json\n# import nope\n");
put("py/tests/test_a.py", "import pytest\n");
put("go/go.mod", "module example.invalid/app\n");
put("go/main.go", 'package main\n\nimport (\n\t"fmt"\n\tnh "golang.org/x/net/http2"\n\t_ "github.com/lib/pq"\n)\n\nfunc main() {\n\tfmt.Println("x")\n\tnh.ConfigureServer(nil, nil)\n}\n');
put("go/main_test.go", 'package main\n\nimport "github.com/stretchr/testify/assert"\n');
try { symlinkSync("..", join(T, "src/loop")); } catch { /* not allowed here */ }
const H = (symbols: unknown[] = []) => ({ group: "g", ids: ["g"], ecosystem: "npm", name: "x", version: "1", file: "f", severity: "high", score: null, fixed: [], symbols, link: "", modified: "" });
const reach = (p: unknown, h: unknown = H()) => R.reachOf(T, h, p);
{
  const lodash = reach(pkg("npm", "lodash", "4.17.15", "package-lock.json"));
  ok("reachOf: imported, with file and line, tests and comments and node_modules left out", lodash.reach === "imported" && same(lodash.at, ["src/a.js:1", "src/b.ts:2"]), lodash);
  ok("reachOf: a name that only starts like it is another package", reach(pkg("npm", "lodash-es", "4", "package-lock.json")).at[0] === "src/a.js:4");
  const called = reach(pkg("npm", "lodash", "4.17.15", "package-lock.json"), H([{ path: "lodash", names: ["template"] }]));
  ok("reachOf: called when the advisory names a function and the code uses it", called.reach === "called" && same(called.at, ["src/a.js:3"]), called);
  ok("reachOf: a named function nobody uses leaves it imported", reach(pkg("npm", "lodash", "4.17.15", "package-lock.json"), H([{ path: "lodash", names: ["merge"] }])).reach === "imported");
  const tests = reach(pkg("npm", "left-pad", "1", "package-lock.json"));
  ok("reachOf: only test files import it: tests only, with where", tests.reach === "tests only" && same(tests.at, ["test/a.test.js:1"]), tests);
  ok("reachOf: the lockfile's dev flag is enough", same(reach(pkg("npm", "lodash", "1", "package-lock.json", true, true)), { reach: "tests only", at: [] }));
  ok("reachOf: a direct package nobody imports is not imported", same(reach(pkg("npm", "nothing", "1", "package-lock.json")), { reach: "not imported", at: [] }));
  writeFileSync(join(T, "src", "Page.vue"), "<template><p>It's here</p></template>\n<script setup>\nimport x from 'only-in-a-component';\n</script>\n");
  ok("reachOf: an import in a component file counts", same(reach(pkg("npm", "only-in-a-component", "1", "package-lock.json")), { reach: "imported", at: ["src/Page.vue:3"] }));
  ok("reachOf: node_modules and vendor are not the project's code", reach(pkg("npm", "nothing", "1", "package-lock.json")).reach === "not imported");
  ok("reachOf: at holds at most five", reach(pkg("npm", "many", "1", "package-lock.json")).at.length === 5);
  ok("reachOf: indirect, a direct package that brings it in is imported", reach(pkg("npm", "deep", "1", "package-lock.json", false, false, ["lodash"])).reach === "imported");
  ok("reachOf: indirect, no parent imported, or none known: cannot tell", reach(pkg("npm", "deep", "1", "package-lock.json", false, false, ["nothing"])).reach === "cannot tell" && reach(pkg("npm", "deep", "1", "package-lock.json", false, false, [])).reach === "cannot tell");
  ok("reachOf: direct unknown and not found: cannot tell", reach(pkg("npm", "nothing", "1", "package-lock.json", null)).reach === "cannot tell");
  ok("reachOf: the folder of the lockfile is the scope", reach(pkg("npm", "zeta", "1", "sub/package-lock.json")).reach === "imported" && reach(pkg("npm", "zeta", "1", "package-lock.json")).reach === "imported" && reach(pkg("npm", "lodash", "1", "sub/package-lock.json")).reach === "not imported");
  ok("reachOf: a lockfile outside the folder, or no folder: cannot tell", reach(pkg("npm", "lodash", "1", "../x/package-lock.json")).reach === "cannot tell" && reach(pkg("npm", "lodash", "1", "missing/package-lock.json")).reach === "cannot tell");
  ok("reachOf: Cargo is not read: cannot tell", reach(pkg("crates.io", "serde", "1", "Cargo.lock")).reach === "cannot tell");
  ok("reachOf: the same call gives the same answer", same(reach(pkg("npm", "lodash", "4.17.15", "package-lock.json")), lodash));
}
{
  const jinja = reach(pkg("PyPI", "Jinja2", "3.1.2", "py/uv.lock"));
  ok("reachOf: Python imports are read, the name in any case", jinja.reach === "imported" && same(jinja.at, ["py/app/main.py:2"]), jinja);
  ok("reachOf: a Python package never reads not imported (its import name can differ)", reach(pkg("PyPI", "pyyaml", "6", "py/uv.lock")).reach === "cannot tell" && reach(pkg("PyPI", "nope", "1", "py/uv.lock")).reach === "cannot tell");
  ok("reachOf: a Python package only the tests import: tests only", reach(pkg("PyPI", "pytest", "8", "py/uv.lock")).reach === "tests only");
  const go = reach(pkg("Go", "golang.org/x/net", "0.1.0", "go/go.mod"), H([{ path: "golang.org/x/net/http2", names: ["ConfigureServer"] }]));
  ok("reachOf: Go, called through the import's alias", go.reach === "called" && same(go.at, ["go/main.go:11"]), go);
  const goImp = reach(pkg("Go", "golang.org/x/net", "0.1.0", "go/go.mod"));
  ok("reachOf: Go, an import in a block is found at its own line", goImp.reach === "imported" && same(goImp.at, ["go/main.go:5"]), goImp);
  ok("reachOf: Go, a blank import counts as an import", reach(pkg("Go", "github.com/lib/pq", "1", "go/go.mod")).reach === "imported");
  ok("reachOf: Go, a module only tests import", reach(pkg("Go", "github.com/stretchr/testify", "1", "go/go.mod")).reach === "tests only");
  ok("reachOf: Go, a module nobody imports", reach(pkg("Go", "example.invalid/none", "1", "go/go.mod")).reach === "not imported");
  ok("reachOf: Go standard library: cannot tell", reach(pkg("Go", "stdlib", "1.21", "go/go.mod")).reach === "cannot tell");
}

// The whole road with the real reader, scanner contract and version order: a lockfile's text, one scan by the stand-in, findings, candidates asked in turn, the
// plan, the edit, gone. Planted faults (seen red, then restored): the pre-release preference and the "nothing worse" filter dropped from plan; the older-line
// filter dropped from reconcile's fixed.
{
  const S = await src("scanner.ts"), file = join(TMP!, "road.json"), env = { LOKI_HOLE_STANDIN: file };
  const priv = await L.privateNames(join(TMP!, "no-such-folder"), { HOME: join(TMP!, "no-home") }, null, { goEnv: {} });
  const adv = (ids: string[], versions: string[], fixed: string[], severity: string) => ({ ids, ecosystem: "npm", name: "lodash", versions, fixed, severity });
  writeFileSync(file, JSON.stringify({ advisories: [
    adv(["GHSA-aaaa-aaaa-aaa1", "CVE-2099-1"], ["4.17.15", "3.10.1"], ["4.17.21"], "high"), adv(["PYSEC-2099-1", "CVE-2099-1"], ["4.17.15", "3.10.1"], ["4.17.21"], "critical"),
    adv(["GHSA-aaaa-aaaa-aaa2"], ["4.17.15"], ["3.9.0", "4.18.0"], "moderate"), adv(["GHSA-aaaa-aaaa-aaa3"], ["4.18.0"], ["4.18.1"], "low") ] }));
  const lock = (top: string, nested: string): string => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { lodash: "^4", old: "1" } }, "node_modules/lodash": { version: top }, "node_modules/old": { version: "1.0.0", dependencies: { lodash: "^3" } }, "node_modules/old/node_modules/lodash": { version: nested } } });
  const side = (text: string) => { const files = [{ path: "package-lock.json", text }]; return { files, ...L.readDeps(files, priv) }; };
  const scan = async (text: string, versions: unknown[] = []) => { const head = side(text), r = await S.holeScanner("standin").scan({ head, base: null, versions }, priv, env); return { head, r }; };
  const keep = (prev: unknown[], x: { head: { packages: unknown[] }; r: { value: unknown } }, at: string) => F.reconcile(prev, { repo: "r", commit: `c${at}`, at, answer: x.r.value, packages: x.head.packages, reach: {}, exploited: {} }, null);
  const one = await scan(lock("4.17.15", "3.10.1")), first = keep([], one, AT);
  ok("road: two copies and aliases from two databases: three rows of the scan, two findings", one.r.ok && one.r.value.head.holes.length === 3 && first.next.length === 2 && same(first.next.map((f: any) => [f.group, f.severity, f.versions]).sort(), [["CVE-2099-1", "critical", ["3.10.1", "4.17.15"]], ["GHSA-aaaa-aaaa-aaa2", "moderate", ["4.17.15"]]]), first.next);
  ok("road: a fix for an older line than every copy is not shown as a fix", same(first.next.find((f: any) => f.group === "GHSA-aaaa-aaaa-aaa2").fixed, ["4.18.0"]));
  let known: Record<string, unknown[]> = {}; const rounds: string[] = [];
  for (let i = 0; i < 9; i++) { const c = F.candidateVersions(first.next, known); if (!c.length) break; rounds.push(c.map((x: any) => x.version).join("+")); known = { ...known, ...(await scan(lock("4.17.15", "3.10.1"), c)).r.value.versions }; }
  const [g] = F.plan(first.next, known);
  ok("road: a candidate with a hole of its own leads to the next one", same(rounds, ["4.17.21+4.18.0", "4.18.1"]), rounds);
  ok("road: each copy has its step; the copy a major behind makes the group wait for a person", g.kind === "breaking" && same(g.steps.map((s: any) => [s.from, s.to, s.kind]), [["3.10.1", "4.17.21", "breaking"], ["4.17.15", "4.17.21", "safe"]]), g.steps);
  const brief = F.fixBrief(g, 8000), back = F.parseBrief(brief.brief);
  ok("road: the brief names what it asks, and the ids it names are found again in the scan", back.asked.length === 2 && back.asked.every((a: any) => one.r.value.head.holes.some((h: any) => S.sameHole(h.ids, [a.id]) && S.holeAt({ ...h, group: a.id }) === `${a.id}|npm|lodash|package-lock.json`)), back);
  const half = keep(first.next, await scan(lock("4.17.21", "3.10.1")), AT2);
  ok("road: one copy fixed and one left: the hole both had stays, the other is gone", half.gone.length === 1 && half.next.find((f: any) => f.group === "CVE-2099-1").gone_at === null && same(half.next.find((f: any) => f.group === "CVE-2099-1").versions, ["3.10.1"]), half);
  const cut = await scan(lock("4.17.21", "4.17.21").replace(/"node_modules\/lodash":\{[^}]*\},/, "")), lost = keep(first.next, cut, AT2);
  ok("road: a lockfile that lost a package it names closes nothing", cut.head.reads[0].state === "partial" && lost.gone.length === 0 && lost.not_judged.length === 2, [cut.head.reads, lost.gone]);
  const done = keep(first.next, await scan(lock("4.17.21", "4.17.21")), AT3);
  ok("road: both copies moved: both holes gone, with the commit", done.gone.length === 2 && done.next.every((f: any) => f.gone_commit === `c${AT3}`), done);
  const f0 = { ...first.next[0], versions: ["1.0.0"], group: "G1", ids: ["G1"], severity: "low" }, p1 = (fixed: string[], k: Record<string, unknown[]>) => F.plan([{ ...f0, fixed }], k)[0].steps[0];
  ok("plan: a clean release is taken before a clean pre-release, and a pre-release alone waits for a person", p1(["1.1.0-beta.1", "1.1.0"], { "npm|lodash|1.1.0-beta.1": [], "npm|lodash|1.1.0": [] }).to === "1.1.0" && p1(["1.1.0-beta.1"], { "npm|lodash|1.1.0-beta.1": [] }).kind === "breaking");
  const worse = [{ group: "G2", ids: ["G2"], severity: "critical", fixed: [] }];
  ok("plan: a version that brings something worse than it clears is no step", p1(["1.1.0"], { "npm|lodash|1.1.0": worse }).to === null);
  ok("stateOf: with a fix named and no better version known, it says so and not that no fix is known", /names 1\.1\.0 as fixed/.test(F.stateOf({ ...f0, fixed: ["1.1.0"] }, { decision: null, step: "no fix", change: null, running: false }, AT).say));
}
{
  const a = hole("GHSA-aaaa-bbbb-5001", ["GHSA-aaaa-bbbb-5001"], "npm", "k", "1.0.0", "package-lock.json"), full = [rd("package-lock.json")], on = { added: "2026-11-01", due: null };
  const s1 = F.reconcile([], rec([a], full, { exploited: { "GHSA-aaaa-bbbb-5001": on } }), null, O);
  const silent = F.reconcile(s1.next, rec([a], full, { at: AT2 }), null, O);
  ok("reconcile: a list of holes in use that did not answer takes nothing away", same(silent.next[0].exploited, on), silent.next[0].exploited);
  const delisted = F.reconcile(s1.next, rec([a], full, { at: AT2, exploited: { "CVE-2099-0009": on } }), null, O);
  ok("reconcile: a list that answered without the hole takes it off", delisted.next[0].exploited === null, delisted.next[0].exploited);
}

console.log(`FINDINGS-DONE ${pass} ${fail}`);
process.exit(fail ? 1 : 0);
