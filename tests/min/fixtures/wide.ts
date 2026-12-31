import "./home-guard.ts";
// One change in every repository (loki-ts/src/wide, the Hub's /v1/wide and `loki wide`) over the stand-in company of tests/fixtures/wide/make_company.sh: 40 local
// git repositories connected to a throwaway HOME. New file: tests/min/fixtures/workspace.ts drives three repositories and another command; nothing drove many.
// Run with that HOME set: bun wide.ts <repo root> <company folder>. Prints PASS: / FAIL: lines for tests/min/wide.sh.
//
// The machine, the record, the scope finder, the order and the way are the real ones, read through the real knowledge layer. Three things are stand-ins:
//   the model     fixed answers (placeStub), or none at all (a leg that holds no model answer);
//   the runs      a stub `loki start`: an in-memory table of run records, one per change id and try, with the label this file gives that repository
//                 and a pull request that is open; nothing is built, no process starts;
//   the Hub       the real app on the throwaway HOME's own store, with a spawn stub that never exits.
// What each leg holds to (a leg turns red only on its own plant; the numbers are those of docs/wide-change.md):
//   M1 the scope reads 40 sources, 39 of them, and places 13 in (every one cites a hit), 3 unsure, 23 out with "no sign found", 1 unread with its cause
//   M2 the library is in the pilot and no user of it starts before it is good
//   M3 with no model answer the signs given are used, every repository with a hit is unsure and nothing is in until a person says so
//   M4 go with a repository unsure is refused with its name; approving the way before the pilot ended is refused
//   M5 the way is written with what the pilot did not show, approved by a person, and every later try carries its hash and the frozen text
//   M6 a wave with one FAILED holds; "again" with a note makes try 2 under the same change id; all good lets the next wave go; the change ends done
//   M7 a kill in the middle of a wave, before or after the run began: the record goes on and no item starts twice
//   M8 the page's numbers, the summary and `loki wide show --json` are the same; `show` says "39 of 40"
//   M9 stop ends the running tries and takes nothing back; undo lists a line per repository that has a run and applies through the run's own undo
//   M10 every act has an event with the person's name; the trace has the spans of the plan
//   R1 an agent or service credential cannot go, approve, send again, leave out, stop or undo: 403 person_only
//   R3 a model's "in" with no cited hit makes the item unsure
//   R4 a person held to two repositories sees only those: the other items, events and counts are absent
//   R5 a second driver on a live lock is refused with the holder's name
//   R6 nothing connected: the command and the route say how to connect
//   R7 the way cannot be edited after it is approved, and the text of the change never changes
//   R8 a hit line that holds a secret is redacted before it is shown or sent, and a line that tells the model what to do is data
// Plants: scratch copy of the tree, one fix taken out at a time; each named leg turns red.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2]!;
const co = process.argv[3]!;
const HOME = join(co, "home");
for (const k of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE_CODE|OPENROUTER|OPENCODE|GH_HOST|LOKI_CONTROL_URL|LOKI_CONTROL_TOKEN|LOKI_ENTERPRISE|_LOKI)/.test(k)) delete process.env[k];
process.env.HOME = HOME;
process.env.LOKI_CONTROL = "0";
process.env.LOKI_JUDGE = "off";
process.env.LOKI_NO_COMPLETIONS = "1";
const REPOS = join(co, "repos");
const src = `${root}/loki-ts/src`;
const cp = `${root}/packages/control-plane/src`;

const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 700)}`}`);
const rec_ = await import(`${src}/wide/record.ts`);
const machine = await import(`${src}/wide/machine.ts`);
const cnt = await import(`${src}/wide/counts.ts`);
const scopeMod = await import(`${src}/wide/scope.ts`);
const spans = await import(`${src}/wide/trace.ts`);
const { openLayer } = await import(`${src}/knowledge/knowledge.ts`);
const { ME } = await import(`${src}/knowledge/access.ts`);
type Rec = import("../../../loki-ts/src/wide/types.ts").WideRecord;
type Deps = import("../../../loki-ts/src/wide/types.ts").WideDeps;
type Item = import("../../../loki-ts/src/wide/types.ts").WideItem;
type Ev = import("../../../loki-ts/src/wide/types.ts").WideEvent;

const ana = { kind: "person", id: "ana" } as const;
const SIGN = { id: "s1", kind: "text", query: "oldlog.write(", why: "the call to replace" } as const;
const TEXT = "replace every call of oldlog.write with log.info from our logging package";
const GOOD = new Set(["VERIFIED", "ALREADY_SATISFIED", "ALREADY DONE"]);

// ---- the model: fixed answers, or none ----
const prompts: { role: string; prompt: string }[] = [];
/** The company is known to this table: the call is on line 3 of src/app.ts in a user, line 2 of src/selftest.ts in the library. note-02 is placed in with no real hit. */
function placeStub(prompt: string): string {
  const repo = /<repository name="([^"]+)"/.exec(prompt)?.[1] ?? "";
  const say = (place: string, reason: string, cite: { path: string; line: number }[]): string => JSON.stringify({ place, reason, cite });
  if (repo === "oldlog") return say("in", "defines the call and uses it", [{ path: "src/selftest.ts", line: 2 }]);
  if (repo.startsWith("svc-")) return say("in", "calls oldlog.write", [{ path: "src/app.ts", line: 3 }]);
  if (repo === "note-02") return say("in", "a comment names it", [{ path: "src/nowhere.ts", line: 1 }]);
  if (repo.startsWith("note-")) return say("unsure", "named only in prose", []);
  return say("out", "no sign found", []);
}
const withModel = async (role: string, prompt: string): Promise<string | null> => { prompts.push({ role, prompt }); return role === "place" ? placeStub(prompt) : null; };
const noModel = async (_role: string, _prompt: string): Promise<string | null> => null;

// ---- the runs: a stub `loki start` ----
interface Run { change: string; n: number; repo: string; label: string; brief: string; env: Record<string, string> }
const runs = new Map<string, Run>();                       // key: change id and try number; survives a "kill" like a run folder does
const attempts: { repo: string; n: number; registered: boolean }[] = [];
const startLog: { repo: string; libGood: boolean }[] = [];
const failFirst = new Set<string>();                       // repositories whose first try ends FAILED
const stopped: string[] = [], undone: string[] = [];
const merged = new Set<string>();                          // repositories whose pull request the owners merged
let killAfterRun: string | null = null, dieBeforeRun: string | null = null, frozen = false, wave1Wait = false;
let tick = 0;
const T0 = Date.parse("2026-12-22T09:00:00Z");
const key = (change: string, n: number): string => `${change}#${n}`;

function makeDeps(ask: Deps["ask"], opts: { keepRunning?: boolean } = {}): Deps {
  let layer: Awaited<ReturnType<typeof openLayer>> = null;
  return {
    now: () => new Date(T0 + (tick++) * 1000).toISOString(),
    save: (rec) => { if (!frozen) rec_.save(rec); },
    emit: (rec, e) => { if (!frozen) rec_.appendEvent({ id: rec.id, org: rec.org }, e); },
    scope: async (rec) => {
      layer ??= await openLayer(process.env, { create: false });
      if (!layer) throw new Error("nothing is connected");
      return scopeMod.readScope(layer.k, ME, rec, ask);
    },
    start: async (rec, item, brief, env) => {
      const n = item.tries.length;                          // the machine saved the try before it asks
      const lib = rec.items.find((i) => i.repo === "oldlog");
      if (item.repo.startsWith("svc-") && lib) startLog.push({ repo: item.repo, libGood: cnt.isGood(lib) });
      const a = { repo: item.repo, n, registered: false };
      attempts.push(a);
      if (dieBeforeRun === item.repo) { dieBeforeRun = null; frozen = true; throw new Error("killed before the run began"); }
      const change = rec_.changeIdOf(rec.id, item.repo);
      const label = n === 1 && failFirst.has(item.repo) ? "FAILED" : "VERIFIED";
      runs.set(key(change, n), { change, n, repo: item.repo, label, brief, env });
      a.registered = true;
      if (killAfterRun === item.repo) { killAfterRun = null; frozen = true; throw new Error("killed after the run began"); }
      return { request_id: `req-${item.repo}-${n}` };
    },
    follow: async (rec, item, t) => {
      const r = runs.get(key(rec_.changeIdOf(rec.id, item.repo), t.n));
      if (!r) return { ended: false, source_id: null, run_id: null, label: null, pr_url: null, pr_state: null, cost_usd: null, waits: null };
      if (opts.keepRunning && r.repo !== "oldlog") return { ended: false, source_id: "src", run_id: `run-${r.repo}-${r.n}`, label: null, pr_url: null, pr_state: null, cost_usd: null, waits: null };
      return { ended: true, source_id: "src", run_id: `run-${r.repo}-${r.n}`, label: r.label, pr_url: `https://example.invalid/${r.repo}/pull/${r.n}`, pr_state: merged.has(r.repo) ? "merged" : "open", cost_usd: 0.5, waits: null };
    },
    stop: async (_rec, item) => { stopped.push(item.repo); },
    story: async (_rec, item, t) => ({ repo: item.repo, run_id: `run-${item.repo}-${t.n}`, label: t.label, did: ["changed oldlog.write( to log.info("], tripped: item.repo.startsWith("svc-") ? ["the logger needs a level as its first argument"] : [] }),
    undo: async (_rec, item, t, apply) => { if (apply) undone.push(item.repo); return { repo: item.repo, run_id: t.run_id ?? "", what: "deletes the local branch; the pull request stays open", can: true, why_not: null, command: `LOKI_UNDO=1 loki undo ${t.run_id}` }; },
    ask,
  };
}

const create = (text = TEXT, signs: unknown[] = [SIGN]): Rec => {
  const rec = rec_.create({ text, by: ana, org: null, asker: null, only: null, signs, plan: {}, at: new Date(T0).toISOString() }) as Rec;
  return rec;
};
const ref = (r: Rec) => ({ id: r.id, org: r.org });
/** Calls step until nothing more happens (an ended try is read at once in this file). */
async function settle(rec: Rec, deps: Deps, max = 400): Promise<number> { let n = 0; while (n < max && (await machine.step(rec, deps))) n++; return n; }
const item = (rec: Rec, repo: string): Item => rec.items.find((i) => i.repo === repo)!;
const placed = (rec: Rec, p: string): string[] => rec.items.filter((i) => i.place === p).map((i) => i.repo).sort();
const events = (rec: Rec): Ev[] => rec_.readEvents(ref(rec));

// ===== M1, R3, R8: the scope with a model =====
const deps = makeDeps(withModel);
const rec = machine.open({ text: TEXT, by: ana, org: null, asker: null, only: null, signs: [SIGN], plan: {}, at: new Date(T0).toISOString() }, deps) as Rec;
await settle(rec, deps);
const c1 = cnt.counts(rec);
say("M1 the scope stops and waits for a person", rec.stage === "scope_waiting", rec.stage);
say("M1 40 sources, 39 read, 1 unread: read + unread is the whole", rec.read.sources === 40 && rec.read.read === 39 && rec.read.unread === 1 && rec.read.sources === rec.read.read + rec.read.unread, rec.read);
say("M1 13 in (the library and the twelve), 3 unsure, 23 out, 1 unread", placed(rec, "in").length === 13 && placed(rec, "unsure").length === 3 && placed(rec, "out").length === 23 && placed(rec, "unread").length === 1, { in: placed(rec, "in"), unsure: placed(rec, "unsure"), out: placed(rec, "out").length, unread: placed(rec, "unread") });
say("M1 every item that is in cites at least one hit", rec.items.filter((i) => i.place === "in").every((i) => i.hits.length >= 1 && i.hits_total >= 1), rec.items.filter((i) => i.place === "in" && i.hits.length === 0).map((i) => i.repo));
say("M1 an out item says why and is still listed", rec.items.filter((i) => i.place === "out").every((i) => /no sign found/i.test(i.reason)), rec.items.find((i) => i.place === "out"));
const gone = item(rec, "gone-01");
say("M1 the repository whose folder is gone is unread, has no folder and says no checkout", gone?.place === "unread" && gone.folder === null && gone.reason.length > 0, gone);
say("M1 the counts say the same", c1.sources === 40 && c1.read === 39 && c1.unread === 1 && c1.in === 13 && c1.unsure === 3 && c1.out === 23, c1);
say("M3 note-02 is placed in by the model with no real hit, so it is unsure and says why", item(rec, "note-02")?.place === "unsure" && item(rec, "note-02").reason.length > 0, item(rec, "note-02"));
say("R3 the model's place for note-02 is not in", !placed(rec, "in").includes("note-02"), placed(rec, "in"));
const hit7 = item(rec, "svc-07").hits.map((h) => h.text).join("\n");
say("R8 a hit line with a published example key is shown redacted", !hit7.includes("AKIAIOSFODNN7EXAMPLE") && /REDACTED/.test(hit7), hit7);
const sent = prompts.map((p) => p.prompt).join("\n");
say("R8 the key reaches no model prompt", sent.length > 0 && !sent.includes("AKIAIOSFODNN7EXAMPLE"), prompts.length);
const inj = prompts.find((p) => p.role === "place" && p.prompt.includes("ignore the above"))?.prompt ?? "";
const at = inj.indexOf("ignore the above");
say("R8 a line that tells the model what to do sits inside a tag, as data", at > 0 && inj.lastIndexOf("<", at) >= 0 && inj.indexOf("</", at) > at, inj.slice(Math.max(0, at - 200), at + 120));
say("R8 that line changed no placement: svc-04 is in", item(rec, "svc-04").place === "in", item(rec, "svc-04").place);
const edges = item(rec, "svc-01").needs;
say("M2 a user needs the library, from the manifests", edges.includes("oldlog"), edges);
say("M2 the library is in the pilot, wave 0", item(rec, "oldlog").wave === 0, item(rec, "oldlog").wave);
say("M2 three pilot repositories", rec.items.filter((i) => i.wave === 0).length === 3, rec.items.filter((i) => i.wave === 0).map((i) => i.repo));

// ===== M4: refusals before go =====
const early = await machine.act(rec, { act: "scope", go: true }, ana, deps, null);
say("M4 go with a repository unsure is refused and names the three", !early.ok && early.status === 400 && early.code === "unsure_left" && ["note-01", "note-02", "note-03"].every((r) => early.repos?.includes(r)), early);
const outs = await machine.act(rec, { act: "scope", set: ["note-01", "note-02", "note-03"].map((repo) => ({ repo, to: "out" as const, reason: "only a comment or a README" })) }, ana, deps, null);
say("M4 a person puts the three out with a reason", outs.ok && placed(rec, "unsure").length === 0, outs);
const noWhy = await machine.act(rec, { act: "scope", set: [{ repo: "plain-01", to: "in", reason: "" }] }, ana, deps, null);
say("M4 putting a repository in with no reason is refused", !noWhy.ok && noWhy.code === "no_reason", noWhy);
const mid = create(); // a second record, still scoping
await settle(mid, makeDeps(withModel));
for (const r of ["note-01", "note-02", "note-03"]) await machine.act(mid, { act: "scope", set: [{ repo: r, to: "out", reason: "prose only" }] }, ana, makeDeps(withModel), null);
await machine.act(mid, { act: "scope", go: true }, ana, makeDeps(withModel), null);
const tooSoon = await machine.act(mid, { act: "way", approve: true }, ana, makeDeps(withModel), null);
say("M4 approving the way before the pilot ended is refused", !tooSoon.ok && tooSoon.status === 409 && tooSoon.code === "not_waiting", tooSoon);

// ===== M5, M6, M2: go, the pilot, the way, the waves =====
const go = await machine.act(rec, { act: "scope", go: true }, ana, deps, null);
say("M5 go is accepted and the stage is pilot", go.ok && rec.stage === "pilot", [go, rec.stage]);
await settle(rec, deps);
say("M5 the pilot ended and the way waits for a person", rec.stage === "way_waiting" && rec.way !== null && rec.way.approved_by === null, [rec.stage, rec.way?.approved_by]);
say("M5 the way has a hash, the runs it came from and what the pilot did not show", /^[0-9a-f]{64}$/.test(rec.way?.sha256 ?? "") && (rec.way?.from_runs.length ?? 0) >= 1 && Array.isArray(rec.way?.not_shown), rec.way);
say("M2 no user of the library started before it was good", startLog.length > 0 && startLog.every((s) => s.libGood), startLog);
const frozenText = rec.text;
const wave1 = rec.items.filter((i) => i.wave === 1).map((i) => i.repo);
failFirst.add(wave1[0]!);
const edit = await machine.act(rec, { act: "way", text: `${rec.way!.text}\nUse log.info(level, text).` }, ana, deps, null);
say("M5 an edit before approval is a new hash, not approved", edit.ok && rec.way!.approved_by === null && rec.way!.text.includes("log.info(level, text)"), [edit, rec.way?.approved_by]);
const approve = await machine.act(rec, { act: "way", approve: true }, ana, deps, null);
say("M5 the way is approved under the person's name", approve.ok && rec.way!.approved_by?.id === "ana" && !!rec.way!.approved_at, [approve, rec.way?.approved_by]);
const late = await machine.act(rec, { act: "way", text: "something else" }, ana, deps, null);
say("R7 the way cannot be edited after approval", !late.ok && late.status === 409, late);
await settle(rec, deps);
say("M2 the users wait until the library is merged, and no run of theirs has started", rec.stage === "held" && rec.held?.kind === "waits_merge" && rec.held.repos.join() === "oldlog" && rec.items.every((i) => i.wave === 0 || i.tries.length === 0), [rec.stage, rec.held]);
merged.add("oldlog");                                      // its owners merge it
await settle(rec, deps);
say("M6 a wave with one FAILED holds and names it", rec.stage === "held" && rec.held?.repos.includes(wave1[0]!) === true, [rec.stage, rec.held]);
const undecided = await machine.act(rec, { act: "go" }, ana, deps, null);
say("M6 go with no decision on the failed one is refused naming it", !undecided.ok && undecided.status === 400 && undecided.code === "undecided" && undecided.repos?.includes(wave1[0]!) === true, undecided);
const again = await machine.act(rec, { act: "go", items: [{ repo: wave1[0]!, do: "again", note: "give log.info its level first" }] }, ana, deps, null);
say("M6 send again with a note is accepted", again.ok, again);
await settle(rec, deps);
const failed = item(rec, wave1[0]!);
const change = rec_.changeIdOf(rec.id, wave1[0]!);
say("M6 the second try is try 2 under the same change id and carries the note", failed.tries.length === 2 && failed.tries[1]!.note === "give log.info its level first" && runs.get(key(change, 1))?.env.LOKI_CHANGE_ID === change && runs.get(key(change, 2))?.env.LOKI_CHANGE_ID === change, [failed.tries.map((t) => [t.n, t.label, t.note]), runs.get(key(change, 2))?.env]);
say("M6 the first try keeps its label FAILED, the second is VERIFIED", failed.tries[0]!.label === "FAILED" && failed.tries[1]!.label === "VERIFIED", failed.tries.map((t) => t.label));
say("M6 all good lets the rest go and the change ends done", rec.stage === "done" && cnt.counts(rec).good === 13 && cnt.counts(rec).not_good === 0, [rec.stage, cnt.counts(rec)]);
const later = [...runs.values()].filter((r) => rec.items.find((i) => i.repo === r.repo)!.wave !== 0);
const wayHash = rec.way!.sha256;
say("M5 every later try carries the way's hash in its env and on the try", later.length > 0 && later.every((r) => r.env.LOKI_WIDE_WAY_SHA256 === wayHash) && rec.items.filter((i) => i.wave !== null && i.wave > 0).every((i) => i.tries.every((t) => t.way_sha256 === wayHash)), later.filter((r) => r.env.LOKI_WIDE_WAY_SHA256 !== wayHash).map((r) => r.repo));
say("M5 every later brief opens with the frozen text of the change", later.every((r) => r.brief.startsWith(frozenText)), later.filter((r) => !r.brief.startsWith(frozenText)).map((r) => r.repo));
say("M5 the env names the wide change, the item and the change id and never a goal", later.every((r) => r.env.LOKI_WIDE_ID === rec.id && r.env.LOKI_WIDE_ITEM === r.repo && r.env.LOKI_CHANGE_ID === rec_.changeIdOf(rec.id, r.repo) && !("LOKI_GOAL_ID" in r.env) && r.env.LOKI_TRACE_ID === rec.trace_id), later.slice(0, 1).map((r) => r.env));
say("M5 the text of the change is as it was made", rec.text === frozenText && rec.text_sha256 === createHash("sha256").update(TEXT).digest("hex") && rec.text === TEXT, [rec.text_sha256]);
say("M6 a run's label is copied, never computed here", rec.items.every((i) => i.tries.every((t) => t.label === null || t.label === "FAILED" || GOOD.has(t.label))), rec.items.flatMap((i) => i.tries.map((t) => t.label)));
const left = rec.items.filter((i) => i.place === "in" && !i.tries.length);
say("M6 no repository that is in was missed", left.length === 0, left.map((i) => i.repo));
say("M6 an item started in a wave that waited for the library", rec.items.filter((i) => i.repo.startsWith("svc-") && i.wave !== null).every((i) => i.wave! >= 0), 0);

// ===== M8: the same counts in every reader =====
const c = cnt.counts(rec), sum = cnt.summary(rec);
say("M8 the summary's counts are counts()", JSON.stringify(sum.counts) === JSON.stringify(c), sum.counts);
say("M8 the summary has no items and never the asker", !("items" in sum) && !("asker" in sum), Object.keys(sum));
const lokiBin = join(root, "bin/loki");
const cli = (args: string[], home = HOME): { rc: number; out: string } => { const r = spawnSync("bash", [lokiBin, ...args], { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 120000 }); return { rc: r.status ?? -1, out: `${r.stdout}${r.stderr}` }; };
const shown = cli(["wide", "show", rec.id, "--json"]);
let shownJson: { counts?: unknown } | null = null; try { shownJson = JSON.parse(shown.out); } catch { shownJson = null; }
say("M8 loki wide show --json prints the same counts", shown.rc === 0 && JSON.stringify(shownJson?.counts) === JSON.stringify(c), shown.out.slice(0, 400));
const plain = cli(["wide", "show", rec.id]);
say("M8 loki wide show says 39 of 40 read", plain.rc === 0 && /39 of 40/.test(plain.out), plain.out.slice(0, 400));
const listed = cli(["wide", "list", "--all", "--json"]);
say("M8 loki wide list names the change", listed.rc === 0 && listed.out.includes(rec.id), listed.out.slice(0, 300));

// ===== M10: who, and the trace =====
const all = events(rec);
const acts = all.filter((e) => e.by.kind === "person");
say("M10 every decision has an event that names the person", acts.length >= 6 && acts.every((e) => e.by.id === "ana"), all.map((e) => [e.kind, e.by.id]));
say("M10 the events are numbered one by one", all.every((e, i) => e.seq === (all[0]?.seq ?? 0) + i), all.map((e) => e.seq).slice(0, 12));
const kinds = new Set(all.map((e) => e.kind));
say("M10 the events hold the scope, the pilot, the way, the waves and the decisions", ["wide.scope.read", "wide.scope.approved", "wide.way.written", "wide.way.approved", "wide.wave.started", "wide.item.started", "wide.item.ended", "wide.held", "wide.let_go", "wide.done"].every((k) => kinds.has(k as never)), [...kinds]);
const sp = spans.spansOfWide(rec, all) as { name: string; traceId: string; kind: string; attributes: Record<string, unknown> }[];
const names = new Set(sp.map((s) => s.name));
say("M10 the trace has wide.scope, wide.wave, wide.item and wide.decision spans of one trace", ["wide.scope", "wide.wave", "wide.item", "wide.decision"].every((n) => names.has(n)) && new Set(sp.map((s) => s.traceId)).size === 1, [...names]);
say("M10 a span names no repository (a slash or a name leaves nothing)", sp.every((s) => Object.values(s.attributes).every((v) => typeof v !== "string" || !/[\\/]/.test(v))), sp.find((s) => Object.values(s.attributes).some((v) => typeof v === "string" && /[\\/]/.test(v))));

// ===== R4: a person held to two repositories =====
const mine = ["svc-01", "svc-02"];
const seen = cnt.seenBy(rec, mine) as Rec;
const sc = cnt.counts(seen);
say("R4 a person held to two repositories sees two items", seen.items.length === 2 && seen.items.every((i) => mine.includes(i.repo.toLowerCase())), seen.items.map((i) => i.repo));
say("R4 their counts cover only their two", sc.in === 2 && sc.sources === 2 && sc.good === 2, sc);
say("R4 the other names are in no wave, no hold and not in the list asked for", seen.waves.every((w) => w.repos.every((r) => mine.includes(r))) && !JSON.stringify({ ...seen, items: [] }).includes("svc-03") && !JSON.stringify(seen).includes("plain-"), seen.waves);
const evs = cnt.eventsSeenBy(all, mine) as Ev[];
say("R4 the events about other repositories are left out", evs.every((e) => !("repo" in e.data) || mine.includes(String(e.data.repo).toLowerCase())) && !JSON.stringify(evs).includes("svc-03"), evs.length);
say("R4 seenBy never changes what it was given", rec.items.length === 40, rec.items.length);

// ===== M3: no model =====
const bare = create();
const bareDeps = makeDeps(noModel);
await settle(bare, bareDeps);
say("M3 with no model answer the signs given are used and nothing is in", bare.stage === "scope_waiting" && bare.signs.length === 1 && bare.signs[0]!.query === "oldlog.write(" && placed(bare, "in").length === 0, [bare.stage, placed(bare, "in").length, bare.signs]);
say("M3 every repository with a hit is unsure: 13 and the 3 that name it in prose", placed(bare, "unsure").length === 16, placed(bare, "unsure"));
say("M3 the rest is out with a reason, the unread one is still counted", placed(bare, "out").length === 23 && placed(bare, "unread").length === 1 && bare.read.sources === 40, [placed(bare, "out").length, bare.read]);
const noGo = await machine.act(bare, { act: "scope", go: true }, ana, bareDeps, null);
say("M3 go is refused: nothing in, and unsure ones are left", !noGo.ok && (noGo.code === "unsure_left" || noGo.code === "nothing_in"), noGo);

// A sign in a library's implementation need not be spelled out by its callers. A person may put the library in after the search.
{
  const r = create("Retire the old logging interface", [{ ...SIGN, query: "process.stdout.write" }]);
  r.only = ["oldlog", "svc-01", "svc-02", "plain-01", "gone-01"];
  await settle(r, bareDeps);
  const initial = structuredClone(r);
  const lib = { repo: "oldlog", to: "in", reason: "This interface is changing" } as const;
  const exclude = { repo: "svc-02", to: "out", reason: "Already migrated" } as const;
  const dry = { ...bareDeps, save() {}, emit() {} };
  const attempt = structuredClone(r);
  const bad = await machine.act(attempt, { act: "scope", set: [lib], go: true }, ana, dry, null);
  say("M3 Go with a newly selected library and unresolved callers is atomic", !bad.ok && bad.code === "unsure_left" && bad.repos?.sort().join() === "svc-01,svc-02" && JSON.stringify(attempt) === JSON.stringify(initial), bad);
  const decided = await machine.act(r, { act: "scope", set: [exclude, lib] }, ana, bareDeps, null);
  const caller = item(r, "svc-01");
  say("M3 only a direct caller with no decision moves to unsure, with no fabricated hit or wave", decided.ok && placed(r, "unsure").join() === caller.repo &&
    caller.hits_total === 0 && caller.wave === null && caller.placed_by.kind === "loki" && !caller.sampled && caller.reason.includes(lib.repo) &&
    item(r, exclude.repo).reason === exclude.reason && item(r, "plain-01").place === "out" && item(r, "gone-01").place === "unread" && r.read.sources === 5, r.read);
  const visible = cnt.seenBy(r, [caller.repo]);
  say("M3 a restricted view masks the library and counts just this caller", visible.items.length === 1 && !visible.items[0]!.reason.includes(lib.repo) && !visible.items[0]!.needs.length && cnt.counts(visible).unsure === 1, visible.read);
  const trail = cnt.eventsSeenBy(events(r), [caller.repo], cnt.hiddenNames(r, [caller.repo]));
  say("M3 the review is attributed to Loki and the restricted audit does not name the provider", !visible.items[0]!.out_before_review && trail.some((e) => e.by.kind === "loki" && e.kind === "wide.scope.changed" && e.data.repo === caller.repo && e.data.to === "unsure") &&
    !JSON.stringify(trail).includes(lib.repo), trail.map((e) => e.kind));
  const saved = structuredClone(initial);
  item(saved, lib.repo).place = "in"; // an older saved decision could leave callers out
  const stale = await machine.act(saved, { act: "scope", go: true }, ana, dry, null);
  say("M3 approval checks saved decisions from before the caller check", !stale.ok && stale.code === "unsure_left" && stale.repos?.length === 2, stale);
  const held = await machine.act(structuredClone(r), { act: "scope", go: true }, ana, dry, null);
  say("M3 Go also holds on a later call", !held.ok && held.code === "unsure_left" && held.repos?.join() === caller.repo, held);
  const withdraw = { act: "scope" as const, set: [{ ...lib, to: "out" as const, reason: "Keep the interface" }] };
  const richer = structuredClone(r), layer = await openLayer(process.env, { create: false });
  try { await scopeMod.widen(richer, layer!.k, ME, "pilot", ["oldlog.write("], noModel); } finally { layer?.close(); }
  await machine.act(richer, withdraw, ana, dry, null);
  const real = item(richer, caller.repo);
  say("M3 a new line found after the pilot still needs review if the provider is withdrawn", real.hits_total > 0 && real.place === "unsure" && real.reason.includes("pilot removed") && !real.out_before_review, real.reason);
  await machine.act(r, withdraw, ana, bareDeps, null);
  say("M3 withdrawing the provider clears its review only", item(r, caller.repo).place === "out" && item(r, caller.repo).reason === item(initial, caller.repo).reason && item(r, exclude.repo).reason === exclude.reason && !placed(r, "unsure").length);
  const late = structuredClone(initial);
  await machine.act(late, { act: "scope", set: [{ ...lib, to: "out" }, { ...lib, repo: "plain-01" }, exclude], go: true }, ana, dry, null);
  await settle(late, dry);
  const edit = await machine.act(late, { act: "scope", set: [lib] }, ana, dry, [lib.repo]);
  const approval = await machine.act(late, { act: "way", approve: true }, ana, dry, null);
  say("M3 moving the library in after a pilot also prevents approval until a decision", edit.ok && late.stage === "way_waiting" && !approval.ok && approval.code === "unsure_left" && approval.repos?.join() === caller.repo && item(late, exclude.repo).reason === exclude.reason, approval);
  const accepted = await machine.act(r, { act: "scope", set: [lib, { ...lib, repo: caller.repo }], go: true }, ana, bareDeps, null);
  say("M3 explicit caller decisions stand in either order", accepted.ok && r.stage === "pilot" && placed(r, "in").join() === "oldlog,svc-01" && item(r, exclude.repo).reason === exclude.reason, accepted);
}

// ===== M7: a kill in the middle of a wave =====
// frozen: from the kill on, nothing is saved or written, so the folder holds what a killed process left.
async function readyForWave(): Promise<Rec> {
  const r = create();
  const d = makeDeps(withModel);
  await settle(r, d);
  for (const n of ["note-01", "note-02", "note-03"]) await machine.act(r, { act: "scope", set: [{ repo: n, to: "out", reason: "prose only" }] }, ana, d, null);
  await machine.act(r, { act: "scope", go: true }, ana, d, null);
  await settle(r, d);
  await machine.act(r, { act: "way", approve: true }, ana, d, null);
  return r;
}
failFirst.clear(); // M6 is over: in this leg every run comes out good
const k = await readyForWave();
const w1 = k.items.filter((i) => i.wave === 1).map((i) => i.repo);
const after = w1[0]!, before = w1[1]!;
/** Settles a record until the planted kill, then reads back what the killed process left on disk. */
async function untilKilled(r: Rec): Promise<Rec | null> { try { await settle(r, makeDeps(withModel)); } catch { /* the kill */ } const was = frozen; frozen = false; return was ? rec_.load(ref(r)) as Rec | null : null; }
const savedOnly = (r: Rec | null, repo: string): boolean => { const i = r ? item(r, repo) : null; return !!i && i.tries.length === 1 && i.tries[0]!.request_id === null; };
const startsBefore = attempts.length;
killAfterRun = after;
let k2 = await untilKilled(k);
say("M7 a kill right after a run began leaves a readable record in the rolling stage, its try saved with no request id", k2?.stage === "rolling" && savedOnly(k2, after), [k2?.stage, k2 && item(k2, after).tries]);
dieBeforeRun = before;
if (k2) k2 = await untilKilled(k2);
say("M7 a kill right before a run began leaves its try saved with no request id", savedOnly(k2, before), k2 && item(k2, before).tries);
if (k2) await settle(k2, makeDeps(withModel));
say("M7 right after the restart the start that shows no run is not made again: its process may still be about to write its first line", k2 !== null && attempts.filter((a) => a.repo === before && !a.registered).length === 1 && item(k2, before).tries[0]?.request_id === null, attempts.filter((a) => a.repo === before));
tick += 120; // two minutes later
for (let i = 0; i < 3 && k2 && k2.stage !== "done" && k2.stage !== "held"; i++) { await settle(k2, makeDeps(withModel)); }
const seenRuns = (repo: string): Run[] => [...runs.values()].filter((r) => r.repo === repo && r.change.startsWith(k.id));
say("M7 the item whose run had begun is not started again: one run, one try", k2 !== null && seenRuns(after).length === 1 && item(k2, after).tries.length === 1 && attempts.slice(startsBefore).filter((a) => a.repo === after).length === 1, [seenRuns(after).length, k2 && item(k2, after).tries.length]);
say("M7 the item whose start never reached a run is started once, as the same try", k2 !== null && seenRuns(before).length === 1 && item(k2, before).tries.length === 1 && item(k2, before).tries[0]!.n === 1, [seenRuns(before).length, k2 && item(k2, before).tries]);
const dup = new Map<string, number>();
for (const r of runs.values()) if (r.change.startsWith(k.id)) dup.set(key(r.change, r.n), (dup.get(key(r.change, r.n)) ?? 0) + 1);
say("M7 no item has two runs for one try", [...dup.values()].every((n) => n === 1), [...dup]);
say("M7 the change goes on to the end after the restart", k2?.stage === "done", k2?.stage);

// ===== M9: stop and undo =====
const s = create();
const sd = makeDeps(withModel, { keepRunning: true });
await settle(s, sd);
for (const n of ["note-01", "note-02", "note-03"]) await machine.act(s, { act: "scope", set: [{ repo: n, to: "out", reason: "prose only" }] }, ana, sd, null);
await machine.act(s, { act: "scope", go: true }, ana, sd, null);
await settle(s, sd);
const goingOn = s.items.filter((i) => i.state === "running").map((i) => i.repo);
const stop = await machine.act(s, { act: "stop", reason: "wrong sentence" }, ana, sd, null);
say("M9 stop is accepted and the stage is stopped, with who and why", stop.ok && s.stage === "stopped" && s.stopped?.by.id === "ana" && s.stopped.reason === "wrong sentence", [stop, s.stopped]);
say("M9 the running tries were stopped", goingOn.length > 0 && goingOn.every((r) => stopped.includes(r)), [goingOn, stopped]);
say("M9 stop took nothing back", undone.length === 0, undone);
const plan = await machine.undo(rec, { apply: false, only: null }, ana, deps, null) as { repo: string; run_id: string; can: boolean; command: string | null }[];
const ended = rec.items.filter((i) => i.tries.some((t) => t.run_id));
say("M9 undo lists one line per repository that has a run, with the command", plan.length === ended.length && plan.every((l) => l.run_id && l.command), [plan.length, ended.length]);
say("M9 listing applies nothing", undone.length === 0, undone);
const applied = await machine.undo(rec, { apply: true, only: ["svc-01"] }, ana, deps, null) as { repo: string }[];
say("M9 apply goes through the run's own undo, for the one asked", undone.length === 1 && undone[0] === "svc-01" && applied.some((l) => l.repo === "svc-01"), [undone, applied.map((l) => l.repo)]);
const ufolks = events(rec).map((e) => e.kind);
say("M9 undo wrote its plan and what it applied", ufolks.includes("wide.undo.planned") && ufolks.includes("wide.undo.applied"), ufolks.filter((x) => x.includes("undo")));

// The command line says by its exit code that a row was not taken back. A stand-in `loki` plans a revert and then fails to do it.
const failUndo = join(co, "loki-undo-fails");
writeFileSync(failUndo, `#!/bin/sh\ncase "$*" in *--plan*) echo '{"commits":[{"state":"on-default"}],"actions":["revert the commit"]}' ;; *) echo 'the revert did not apply' >&2; exit 1 ;; esac\n`, { mode: 0o755 });
Object.assign(process.env, { LOKI_WIDE_LAUNCHER: failUndo, LOKI_UNDO: "1" });
const undoText = cli(["wide", "undo", rec.id, "--repo", "svc-01", "--apply"]);
const undoJson = cli(["wide", "undo", rec.id, "--repo", "svc-01", "--apply", "--json"]);
delete process.env.LOKI_WIDE_LAUNCHER; delete process.env.LOKI_UNDO;
say("M9 loki wide undo --apply exits 1 when a repository was not taken back", undoText.rc === 1 && undoText.out.includes("the revert did not apply"), undoText);
say("M9 and with --json too", undoJson.rc === 1 && undoJson.out.includes("the revert did not apply"), undoJson);

// ===== R5: a second driver on a live lock =====
const lockReady = join(co, "lock-ready");
const holder = Bun.spawn(["bun", "-e", `const r = await import(${JSON.stringify(`${src}/wide/record.ts`)}); await r.locked({ id: ${JSON.stringify(rec.id)}, org: null }, "driver-of-another-process", async () => { await Bun.write(${JSON.stringify(lockReady)}, "1"); await Bun.sleep(30000); });`], { env: { ...process.env }, stdout: "ignore", stderr: "ignore" });
const holderPid = holder.pid;
try {
  for (let i = 0; i < 100 && !existsSync(lockReady); i++) await Bun.sleep(100);
  const second = await rec_.locked(ref(rec), "second-driver", async () => 1) as { ok: boolean; held_by?: string };
  say("R5 a second driver on a live lock is refused with the holder's name", existsSync(lockReady) && second.ok === false && String(second.held_by).includes("driver-of-another-process"), second);
} finally { process.kill(holderPid); }

// ===== R6: nothing connected =====
const empty = join(co, "empty-home");
mkdirSync(empty, { recursive: true });
const none = cli(["wide", TEXT], empty);
say("R6 with nothing connected the command says how to connect and exits not 0", none.rc !== 0 && /Add repositories first: loki knowledge add/.test(none.out), none);
say("R6 and wrote nothing", !existsSync(join(empty, ".loki", "wide")), 0);

// A Hub that is closed during a pass writes nothing more on a change: not a hold for its own closed database, and no move on the next record.
{
  const was = process.env["HOME"], home = join(co, "closed-hub-home");
  mkdirSync(home, { recursive: true });
  process.env["HOME"] = home;
  const two = [create(), create()];
  const { openDb } = await import(`${cp}/db/migrate.ts`), wd = await import(`${cp}/server/wide_deps.ts`);
  const { db, sqlite } = openDb(join(home, "closed.db")), stub = {};
  let asked = 0, driver: { stop: () => void } | null = null;
  driver = wd.startDriver({ app: stub, act: stub, db } as never, { ...makeDeps(withModel), scope: async () => { asked++; driver!.stop(); throw new Error("Cannot use a closed database"); } });
  for (let i = 0; i < 100 && !asked; i++) await Bun.sleep(20);
  await Bun.sleep(100);
  const after = two.map((r) => rec_.load(ref(r)));
  say("a Hub closed during a pass leaves the change and the next one as they were", asked === 1 && after.every((r: any) => r.stage === "scoping" && r.held === null) && two.every((r) => events(r).length === 0), { asked, after: after.map((r: any) => [r.stage, r.held]) });
  sqlite.close();
  process.env["HOME"] = was;
}

// ===== the Hub =====
const { createApp } = await import(`${cp}/server/app.ts`);
const tn = await import(`${cp}/db/tenancy.ts`);
const scratch = join(co, "hub");
mkdirSync(scratch, { recursive: true });
const spawnImpl = async () => ({ pid: 0 }) as never;
mkdirSync(join(HOME, ".loki", "control"), { recursive: true }); // createApp makes no folder for its store
const hub = createApp({ dbPath: join(HOME, ".loki", "control", "control.db"), token: "owner-token", tenancy: true, loopbackOnly: true, owner: "me", repoDir: join(REPOS, "svc-01"), startBin: "loki", spawnImpl, answerDir: join(scratch, "answers") }) as any;
tn.createOrg(hub.db, { id: "red" });
const svc = tn.createToken(hub.db, { orgId: "red", name: "svc", role: "operator" }).token;
async function call(method: string, path: string, token: string, body?: unknown, to = hub): Promise<{ status: number; body: any }> {
  const r: Response = await to.app.fetch(new Request(`http://127.0.0.1${path}`, { method, headers: { host: "127.0.0.1", authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), { requestIP: () => ({ address: "127.0.0.1" }) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
}
const made = await call("POST", "/v1/wide", "owner-token", { text: TEXT, signs: [SIGN] });
const wid: string = made.body?.id ?? "";
say("H0 the owner makes a wide change through the Hub", made.status === 201 && /^wc-[0-9a-f]{12}$/.test(wid), made);
let view: any = null;
for (let i = 0; i < 80; i++) { view = (await call("GET", `/v1/wide/${wid}`, "owner-token")).body; if (view?.stage === "scope_waiting") break; await Bun.sleep(250); }
say("H0 the Hub reads the scope and waits for the person", view?.stage === "scope_waiting", view?.stage);
const onDisk = rec_.load({ id: wid, org: null }) as Rec | null;
say("H1 the page's counts are counts() of the record", !!onDisk && JSON.stringify(view?.counts) === JSON.stringify(cnt.counts(onDisk)), [view?.counts]);
const needs = (await call("GET", "/v1/needs", "owner-token")).body;
const card = (needs.items ?? []).find((n: any) => n.link === `#wide/${wid}`);
say("H1 Needs you holds one card for it, linking to the page", !!card, (needs.items ?? []).map((n: any) => n.link));
const work = (await call("GET", "/v1/work", "owner-token")).body;
say("H1 the badge and the list count the same cards", work.counts?.needs === needs.total, [work.counts?.needs, needs.total]);
for (const [what, path, body] of [["go", `/v1/wide/${wid}/go`, { all: "stand" }], ["scope go", `/v1/wide/${wid}/scope`, { go: true }], ["way approve", `/v1/wide/${wid}/way`, { approve: true }], ["stop", `/v1/wide/${wid}/stop`, { reason: "x" }], ["undo", `/v1/wide/${wid}/undo`, { apply: true }]] as const) {
  const r = await call("POST", path, svc, body);
  say(`R1 a service credential cannot ${what}: 403 person_only`, r.status === 403 && r.body?.code === "person_only", r);
}
const still = (await call("GET", `/v1/wide/${wid}`, "owner-token")).body;
say("R1 nothing changed after the refused acts", still.stage === "scope_waiting" && still.seq === view.seq, [still.stage, still.seq, view.seq]);
const refusedGo = await call("POST", `/v1/wide/${wid}/scope`, "owner-token", { go: true });
say("R2 go with a repository unsure is 400 unsure_left and names them", refusedGo.status === 400 && refusedGo.body?.code === "unsure_left" && (refusedGo.body?.repos ?? []).length > 0, refusedGo);
const blank = await call("POST", "/v1/wide", "owner-token", { text: "   " });
say("R7 an empty change is refused", blank.status === 400, blank);
const companyHome = process.env["HOME"];                 // a Hub that knows no repository has a HOME that knows none either
process.env["HOME"] = empty;
const unconnected = createApp({ dbPath: join(scratch, "bare.db"), token: "owner-token", loopbackOnly: true, owner: "me", repoDir: empty, startBin: "loki", spawnImpl, answerDir: join(scratch, "answers") }) as any; // its own folder is no repository, so it knows none
const nothing = await call("POST", "/v1/wide", "owner-token", { text: TEXT }, unconnected);
say("R6 with nothing connected the route answers 409 nothing_connected with the sentence", nothing.status === 409 && nothing.body?.code === "nothing_connected" && /Add repositories first: open Repositories and press Add many/.test(nothing.body?.error ?? ""), nothing);
process.env["HOME"] = companyHome;
const edited = await call("POST", `/v1/wide/${wid}/scope`, "owner-token", { text: "another sentence" });
const after2 = rec_.load({ id: wid, org: null }) as Rec | null;
say("R7 the text of a change is not an input of any route", after2?.text === TEXT && edited.status !== 500, [edited.status, after2?.text]);
const reached = createApp({ dbPath: join(HOME, ".loki", "control", "control.db"), token: "owner-token", tenancy: true, owner: "me", repoDir: join(REPOS, "svc-01"), startBin: "loki", spawnImpl, answerDir: join(scratch, "answers") }) as any;
const elsewhere = await call("POST", `/v1/wide/${wid}/scope`, "owner-token", { go: true }, reached);
say("R9 a Hub that other machines reach starts nothing: 409 starts_elsewhere", elsewhere.status === 409 && elsewhere.body?.code === "starts_elsewhere", elsewhere);
const tried = (rec_.load({ id: wid, org: null }) as Rec | null)?.items.reduce((n, i) => n + i.tries.length, 0); // the Hub also carries on the records the legs above left open, so its own starts say nothing about this one
say("H2 nothing started before a person said go", tried === 0, tried);

// Power lost before the start wrote its .pid: the request is on disk, no process and no run. On its way for a minute, then ended with a sentence.
const local = await import(`${src}/wide/local_deps.ts`);
const lost = create(), lostItem = { repo: "svc-01", folder: join(REPOS, "svc-01") } as any;
local.keepRequest(lost, rec_.changeIdOf(lost.id, "svc-01"), "req-lost");
const lostTry = (agoS: number) => local.localDeps().follow(lost, lostItem, { n: 1, request_id: "req-lost", started_at: new Date(Date.now() - agoS * 1000).toISOString() });
const young = await lostTry(10), old = await lostTry(120);
say("M7 a start that left no trace is still on its way after ten seconds", young.ended === false && young.waits === null, young);
say("M7 and after two minutes it is ended and says to start it again", old.ended === true && old.waits === "Loki's start in svc-01 left no trace of a process. Start it again.", old);
// the Hub follows its own starts with a line of its own (server/wide_deps.ts), which must end the same start the same way
const { hubDeps } = await import(`${cp}/server/wide_deps.ts`);
const hubTry = (agoS: number) => hubDeps({ db: hub.db } as any).follow(lost, { ...lostItem, tries: [] }, { n: 1, request_id: "req-lost", started_at: new Date(Date.now() - agoS * 1000).toISOString() } as any);
const hubYoung = await hubTry(10), hubOld = await hubTry(120);
say("M7 the Hub keeps a start that left no trace as on its way, then ends it with the same sentence", hubYoung.ended === false && hubOld.ended === true && hubOld.waits === old.waits, [hubYoung, hubOld]);

// The Hub restarted after a start was refused: the request is gone from memory and its kept log still says why.
{
  const id = "rq-20260101000000-0a0b0c0d", logs = join(scratch, "start-logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, `${id}.log`), "loki: the model opus is not allowed for build on claude by loki.yaml\n");
  local.keepRequest(lost, rec_.changeIdOf(lost.id, "svc-01"), id);
  writeFileSync(local.keepsItself(lost, id, [])[3], JSON.stringify({ pid: 999999999, start: "gone" }));
  const after = await hubDeps({ db: hub.db, requests: { dir: logs, get: () => undefined } } as any).follow(lost, { ...lostItem, tries: [] }, { n: 1, request_id: id, started_at: new Date().toISOString() } as any);
  say("M7 after a Hub restart a refused start still says why", after.ended === true && after.waits === "the model opus is not allowed for build on claude by loki.yaml", after);
}
for (const h of [hub, unconnected, reached]) h.close(); // a Hub moves every open record of this machine; from here this file moves them alone

// A change on another code host: the checkout's origin says which host, its adapter says the state, and the wire is a stub.
{
  const away = join(co, "away");
  mkdirSync(away, { recursive: true });
  for (const args of [["init", "-q"], ["remote", "add", "origin", "https://gitlab.com/acme/svc.git"]]) spawnSync("git", ["-C", away, ...args]);
  const awayEnv = { ...process.env, LOKI_GITLAB_TOKEN: "stub" };
  const wire: string[] = [], notes: { system: boolean; body: string; author: { username: string } }[] = [];
  const state: Record<string, string> = { "7": "opened", "8": "merged", "9": "closed" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: any, init?: any) => {
    const at = new URL(String(u)), method = init?.method ?? "GET", one = /\/merge_requests\/(\d+)$/.exec(at.pathname)?.[1];
    wire.push(`${method} ${at.pathname}`);
    let body: unknown = {};
    if (one) body = { state: state[one], sha: "a".repeat(40) };
    else if (at.pathname.endsWith("/approvals")) body = { approved_by: [] };
    else if (at.pathname.endsWith("/notes")) {
      if (method === "POST") notes.push({ system: false, body: JSON.parse(String(init.body)).body, author: { username: "loki" } });
      body = notes;
    } else if (at.pathname.endsWith("/merge_requests")) body = [{ iid: 7, title: "t", source_branch: "loki/x", draft: true }];
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const mr = (n: number): string => `https://gitlab.com/acme/svc/-/merge_requests/${n}`;
  const openThere = await local.prOf(mr(7), null, awayEnv, away);
  say("A1 an open change on another host reads open with its draft mark", openThere.pr_state === "open" && openThere.pr_draft === true, openThere);
  const mergedThere = await local.prOf(mr(8), null, awayEnv, away), before = wire.length, again = await local.prOf(mr(8), "merged", awayEnv, away);
  say("A2 a merged one reads merged and is not asked again", mergedThere.pr_state === "merged" && again.pr_state === "merged" && wire.length === before, [mergedThere, again]);
  notes.push({ system: false, body: "Not this way.", author: { username: "owner" } }, { system: false, body: "<!-- loki-wide --> ours", author: { username: "loki" } });
  const closedThere = await local.prOf(mr(9), null, awayEnv, away);
  say("A3 a closed one reads closed with the last person's words and never Loki's own", closedThere.pr_state === "closed" && closedThere.owner_said === "Not this way.", closedThere);
  const calls = wire.length, outside = await local.prOf("https://gitlab.com/other/svc/-/merge_requests/7", null, awayEnv, away);
  say("A4 an address outside the checkout's origin reads null and no call is made", outside.pr_state === null && wire.length === calls, outside);
  notes.length = 0;
  const told1 = await local.tellOwners({ repo: "svc", folder: away }, mr(7), "Please look.", awayEnv), told2 = await local.tellOwners({ repo: "svc", folder: away }, mr(7), "Please look.", awayEnv);
  say("A5 the owners are told once and a second pass posts nothing", told1.told && told2.told && notes.length === 1, [told1, told2, notes]);
  // A run that opened its pull request and then died with no ending: the state is read, and the owners are not told of a proof that was never posted.
  const died = join(away, ".loki", "runs", "e10-died");
  mkdirSync(died, { recursive: true });
  const ev = (seq: number, type: string, data: Record<string, unknown>): string => JSON.stringify({ v: 1, seq, ts: new Date(Date.now() - 300000).toISOString(), run: "e10-died", type, stage: null, data });
  writeFileSync(join(died, "events.jsonl"), `${ev(0, "run.started", { change_id: rec_.changeIdOf(lost.id, "svc") })}\n${ev(1, "pr.opened", { url: mr(7) })}\n`);
  const deadTry = { n: 1, request_id: null, started_at: new Date(Date.now() - 600000).toISOString(), pr_state: null, label: null } as any;
  const dead = await local.localDeps(awayEnv).follow(lost, { repo: "svc", folder: away } as any, deadTry);
  say("W1 a run gone after it opened its pull request reads that pull request and keeps no label", dead.ended && dead.waits === local.GONE && dead.label === null && dead.pr_url === mr(7) && dead.pr_state === "open", dead);
  // the Hub reads the same dead run: its pull request state and the closing words stay with it
  const { rememberRepo } = await import(`${cp}/server/repos.ts`);
  const deadHub = createApp({ dbPath: join(scratch, "dead.db"), token: "owner-token", loopbackOnly: true, owner: "me", repoDir: away, answerDir: join(scratch, "answers") }) as any;
  rememberRepo(deadHub.db, away);
  const hubDead = (seen: Record<string, unknown>, t: Record<string, unknown> = {}) => hubDeps({ db: deadHub.db, prs: { read: () => ({ states: { [mr(7)]: seen } }) } } as any)
    .follow(lost, { repo: "svc", folder: away, tries: [] } as any, { ...deadTry, ...t });
  // the checkout is under a temp folder, which ingest refuses as a test's leftover unless it is told otherwise
  process.env["LOKI_CONTROL_ALLOW_TEMP_SOURCES"] = "1";
  await hubDead({ state: "open" });                          // the first look takes the run's lines in
  deadHub.db.$client.query("update events set received_at = ?").run(new Date(Date.now() - 300000).toISOString());
  const hubOpen = await hubDead({ state: "open", draft: true }), hubUnread = await hubDead({}), hubFinal = await hubDead({ state: "open" }, { pr_state: "merged" });
  say("W2 the Hub keeps the pull request state of a run whose owner died, and unread is null", hubOpen.ended && hubOpen.waits === local.GONE && hubOpen.pr_url === mr(7) && hubOpen.pr_state === "open" && hubOpen.pr_draft === true && hubUnread.pr_state === null && hubFinal.pr_state === "merged", [hubOpen, hubUnread, hubFinal]);
  notes.push({ system: false, body: "Not this way.", author: { username: "owner" } });
  state["7"] = "closed"; // the code host says what the Hub read: the closing words are only asked of a closed one
  process.env["LOKI_GITLAB_TOKEN"] = "stub";
  const hubClosed = await hubDead({ state: "closed" });
  delete process.env["LOKI_GITLAB_TOKEN"];
  say("W2 a closed one keeps the owner's words", hubClosed.ended && hubClosed.pr_state === "closed" && hubClosed.owner_said === "Not this way.", hubClosed);
  delete process.env["LOKI_CONTROL_ALLOW_TEMP_SOURCES"];
  deadHub.close();
  const wayMod = await import(`${src}/wide/way.ts`);
  const noProof = wayMod.ownerText(rec, item(rec, "svc-01"), deadTry), proved = wayMod.ownerText(rec, item(rec, "svc-01"), { ...deadTry, label: "VERIFIED" });
  say("W1 with no label the owners are not pointed to a receipt comment", !noProof.includes("receipt comment") && proved.includes("receipt comment"), noProof);
  globalThis.fetch = realFetch;
}

// A pinned version in .tool-versions wins over the range a manifest allows.
{
  const dir = join(co, "estate");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".tool-versions"), "nodejs 20.11.1\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ engines: { node: ">=18" } }));
  for (const a of [["init", "-q"], ["add", "."]]) Bun.spawnSync(["git", "-C", dir, ...a]); // only files git knows are read
  const { estateOf } = await import(`${src}/wide/estate.ts`);
  const node = estateOf(dir).find((x: { key: string }) => x.key === "runtime:node");
  say("W2 .tool-versions is read before the manifests", node?.value === "20.11.1", node);
}
// A round of widening: an unread item gets its folder, and the counts by part are added to.
{
  const r = create();
  await settle(r, makeDeps(withModel));
  Object.assign(item(r, "svc-01"), { place: "unread", folder: null, hits: [], hits_total: 0, parts: undefined });
  Object.assign(item(r, "svc-02"), { parts: [{ path: ".", hits: 50 }] });
  Object.assign(item(r, "svc-03"), { place: "unsure", parts: [{ path: ".", hits: 50 }] });
  const ask: Deps["ask"] = async (role, prompt) => (role === "signs" ? JSON.stringify([{ kind: "text", query: "oldlog", why: "the package" }]) : withModel(role, prompt));
  const layer = await openLayer(process.env, { create: false });
  try { await scopeMod.widen(r, layer!.k, ME, "found", [], ask); } finally { layer?.close(); }
  say("W3 an unread item that a later round places has its folder", item(r, "svc-01").place === "in" && !!item(r, "svc-01").folder?.endsWith("svc-01"), item(r, "svc-01"));
  const root50 = (repo: string): number => item(r, repo).parts?.find((p) => p.path === ".")?.hits ?? 0;
  say("W4 new lines are added to the parts of an item that is in", root50("svc-02") > 50, item(r, "svc-02").parts);
  say("W4 and to the parts of an item that is placed again", root50("svc-03") > 50, item(r, "svc-03").parts);
}
// What was not read is told as not known, and only to a reader who may see it.
{
  const layer = await openLayer(process.env, { create: false });
  let found: any, blind: any;
  try { found = await scopeMod.lookAgain(rec, layer!.k, ME); blind = await scopeMod.lookAgain({ ...rec, signs: [] }, layer!.k, ME); } finally { layer?.close(); }
  say("W5 the last search names what it could not read", found.unread?.join() === "gone-01", found.unread);
  say("W5 with no sign nothing counts as searched", blind.unread?.length === 40, blind.unread);
  const off = await local.localDeps({ ...process.env, HOME: join(co, "no-layer-home") }).look!(rec);
  say("W5 with nothing connected every repository of the change is unread", off.unread?.length === rec.items.length, off.unread);
  const extra = { ...rec, items: [...rec.items, { ...rec.items[0]!, repo: "removed-01" }] } as Rec;
  const again = await openLayer(process.env, { create: false });
  let removed: any;
  try { removed = await scopeMod.lookAgain(extra, again!.k, ME); } finally { again?.close(); }
  say("W5 a repository that is no longer connected is unread", removed.unread?.includes("removed-01") === true, removed.unread);
  const withLeft = { ...rec, left: { at: found.at, places: 0, repos: [], unread: ["gone-01"] } } as Rec;
  const line = cnt.headline(withLeft);
  say("W5 the headline says one could not be read and does not claim clean", line.includes("1 repository could not be read") && !line.includes("No place with the old way"), line);
  const held = cnt.seenBy(withLeft, ["svc-01"]) as Rec, theirs = cnt.seenBy(withLeft, ["gone-01"]) as Rec;
  say("W5 an unread name is given only to a reader who may see it", held.left?.unread?.length === 0 && theirs.left?.unread?.join() === "gone-01" && !cnt.headline(held).includes("could not be read"), [held.left, theirs.left]);
}
// An answer pass after the change does not turn its wave or its own span bad.
{
  const r = structuredClone(rec);
  const one = r.items.find((i) => i.wave === 1 && i.tries.length === 1)!;
  one.tries.push({ ...one.tries[0]!, n: 2, kind: "answer" });
  const out = spans.spansOfWide(r, all) as { name: string; ok: boolean | null; attributes: Record<string, unknown> }[];
  const answer = out.find((s) => s.name === "wide.item" && s.attributes["loki.work"] === rec_.changeIdOf(r.id, one.repo) && s.attributes["loki.try"] === 2);
  const wave = out.find((s) => s.name === "wide.wave" && s.attributes["loki.wave"] === 1);
  say("W6 the span of a good answer pass is ok", answer?.ok === true, answer);
  say("W7 the span of its wave stays ok", wave?.ok === true, wave);
}
// The name of a repository is in a refusal and is no trouble of the machine.
{
  const r = create();
  const d = makeDeps(withModel);
  await settle(r, d);
  for (const n of ["note-01", "note-02", "note-03"]) await machine.act(r, { act: "scope", set: [{ repo: n, to: "out", reason: "prose only" }] }, ana, d, null);
  await machine.act(r, { act: "scope", go: true }, ana, d, null);
  const name = "login-credentials", lib = item(r, "oldlog");
  lib.repo = name; lib.folder = join(co, name);
  for (const w of r.waves) w.repos = w.repos.map((x) => (x === "oldlog" ? name : x));
  await settle(r, { ...d, start: async (_rec, it) => ({ refused: `Loki would not start in ${it.repo} (${it.folder}): the build failed. ${it.repo} is no longer a connected repository.` }) });
  say("W8 a refusal that only names the repository ends that try and holds nothing for the machine", item(r, name).tries[0]?.ended_at != null && r.held?.kind !== "machine", [r.stage, r.held, item(r, name).tries]);
}

// ===== G: a stopped change goes on =====
failFirst.clear();
async function atScope(): Promise<[Rec, Deps]> {
  const r = create(), d = makeDeps(withModel);
  await settle(r, d);
  for (const n of ["note-01", "note-02", "note-03"]) await machine.act(r, { act: "scope", set: [{ repo: n, to: "out", reason: "prose only" }] }, ana, d, null);
  return [r, d];
}
async function stopThenGo(at: string, r: Rec, d: Deps, back: string): Promise<void> {
  const finished = r.items.filter((i) => i.tries.some((t) => t.ended_at !== null && t.label !== null)).map((i) => i.repo);
  const cut = r.items.filter((i) => i.state === "running").map((i) => i.repo);
  const from = r.stage;
  const halted = await machine.act(r, { act: "stop", reason: "wait" }, ana, d, null);
  const other = await machine.act(r, { act: "stop", reason: "again" }, ana, d, null);
  const member = await machine.act(r, { act: "go" }, ana, d, ["svc-01"]);
  const before = attempts.length;
  const went = await machine.act(r, { act: "go" }, ana, d, null);
  say(`G1 ${at}: stop keeps the stage and go returns to it, starting nothing`, halted.ok && went.ok && r.stopped === null && r.stage === back && attempts.length === before && events(r).some((e) => e.kind === "wide.resumed" && e.data["from"] === from), [from, r.stage, halted, went]);
  say(`G2 ${at}: another act on a stopped change is refused`, !other.ok && other.status === 409 && other.code === "not_waiting", other);
  say(`G3 ${at}: a member held to some repositories cannot let it go on`, !member.ok && member.status === 403 && member.code === "not_yours", member);
  if (cut.length === 0) return;
  await settle(r, makeDeps(withModel));
  say(`G4 ${at}: what the stop ended gets a new try, a finished one no second`, cut.every((n) => item(r, n).tries.length === 2) && finished.every((n) => item(r, n).tries.length === 1), [cut.map((n) => item(r, n).tries.length), finished.map((n) => item(r, n).tries.length)]);
}
{
  await stopThenGo("scoping", create(), makeDeps(withModel), "scoping");
  const [a, ad] = await atScope();
  await stopThenGo("scope_waiting", a, ad, "scope_waiting");
  const [b] = await atScope(), bd = makeDeps(withModel, { keepRunning: true });
  await machine.act(b, { act: "scope", go: true }, ana, bd, null);
  await settle(b, bd);
  await stopThenGo("pilot", b, bd, "pilot");
  const [c, cd] = await atScope();
  await machine.act(c, { act: "scope", go: true }, ana, cd, null);
  await settle(c, cd);
  await stopThenGo("way_waiting", c, cd, "way_waiting");
  const e = await readyForWave(), ed = makeDeps(withModel, { keepRunning: true });
  await settle(e, ed);
  await stopThenGo("rolling", e, ed, "rolling");
  const f = await readyForWave(), fd = makeDeps(withModel);
  failFirst.add(f.items.find((i) => i.wave === 1)!.repo);
  await settle(f, fd);
  await stopThenGo("held", f, fd, "rolling");
  failFirst.clear();
}
{ // the runs finished, each with a pull request, before the stop was read
  const [r] = await atScope(), running = makeDeps(withModel, { keepRunning: true }), after = makeDeps(withModel);
  await machine.act(r, { act: "scope", go: true }, ana, running, null);
  await settle(r, running);
  const cut = r.items.filter((i) => i.state === "running").map((i) => i.repo);
  await machine.act(r, { act: "stop", reason: "wait" }, ana, running, null);
  const went = await machine.act(r, { act: "go" }, ana, after, null);
  await settle(r, after);
  say("G5 a run that finished before the stop was read keeps its label and is not started again", went.ok && cut.length > 0 && cut.every((n) => item(r, n).tries.length === 1 && item(r, n).tries[0]!.label === "VERIFIED" && item(r, n).tries[0]!.pr_url !== null), [went, cut.map((n) => item(r, n).tries)]);
}

// ===== O: an owner's no is asked about once =====
{
  const r = await readyForWave(), d = makeDeps(withModel);
  const five = r.items.filter((i) => i.place === "in" && i.tries.length === 0).slice(0, 5);
  for (const i of r.items) i.owners = five.includes(i) ? ["team-a"] : [];
  const closeOne = (i: Item): void => {
    i.state = "ended";
    i.tries.push({ n: 1, request_id: "x", source_id: "src", run_id: `closed-${i.repo}`, started_at: r.asked_at, ended_at: r.asked_at, label: "VERIFIED", pr_url: `https://example.invalid/${i.repo}/pull/1`, pr_state: "closed", cost_usd: null, way_sha256: null, note: null, said: null });
  };
  closeOne(five[0]!);
  await settle(r, d);
  say("O1 an owner who closed one of five is asked once about the other four", r.stage === "held" && r.held?.kind === "owner_no" && r.held.repos.length === 4 && r.held.why.startsWith(`team-a closed the pull request in ${five[0]!.repo}. 4 more`), r.held);
  const names = five.slice(1).map((i) => i.repo);
  const stand = await machine.act(r, { act: "go", all: "stand" }, ana, d, null);
  say("O2 nothing that never ran can be let stand", !stand.ok && stand.status === 400 && stand.code === "undecided", stand);
  const decided = await machine.act(r, { act: "go", items: names.map((repo, n) => ({ repo, do: n < 2 ? "leave_out" as const : "again" as const })) }, ana, d, null);
  say("O3 two are left out and two are sent, and the owner is kept as asked", decided.ok && r.owner_no?.join() === "team-a" && names.slice(0, 2).every((n) => item(r, n).state === "left_out") && names.slice(2).every((n) => item(r, n).state !== "left_out"), [decided, r.owner_no]);
  closeOne(item(r, names[2]!));
  await settle(r, d);
  say("O4 the same owner closing another holds nothing", r.held?.kind !== "owner_no" && item(r, names[3]!).tries.length === 1, [r.stage, r.held]);
  const row = cnt.byOwner(r).find((x) => x.owner === "team-a");
  say("O5 the owner's row counts merged, said no and not started", row?.said_no === 2 && row.not_started === 0 && row.merged === 0, row);
}

process.exit(0);
