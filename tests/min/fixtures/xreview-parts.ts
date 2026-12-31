import "./home-guard.ts";
// Driver for the reads of a cross review by a provider that is not claude (engine10/stages/xreview.ts): the parts run side by side and merged in read order,
// and the one session of the seal's review in its throwaway copy. The reviewer is a stub session of a non-claude provider. Prints "PASS <leg>" or "FAIL <leg>: <why>", then XREVIEW-PARTS-DONE. No model, no server,
// no network. Usage: HOME=<throwaway> bun xreview-parts.ts <repo root>
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ROOT = process.argv[2]!;
const src = join(ROOT, "loki-ts/src");
const x = await import(join(src, "engine10/stages/xreview.ts")), withheld = await import(join(src, "util/withheld.ts")), hostile = await import(join(src, "features/hostile_input.ts"));
for (const k of ["LOKI_REVIEW_PROVIDER", "LOKI_E10_DEFAULT_BUDGETS", "LOKI_E10_REVIEW_BOX_S", "LOKI_XVENDOR_DEFAULT"]) delete process.env[k];

const TMP = mkdtempSync(join(tmpdir(), "loki-xreview-parts-"));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const same = (got: unknown, want: unknown, w: string): void => ok(JSON.stringify(got) === JSON.stringify(want), `${w}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
let failed = false;
const leg = async (name: string, f: () => Promise<void>): Promise<void> => {
  try { await f(); console.log(`PASS ${name}`); }
  catch (e) { failed = true; console.log(`FAIL ${name}: ${(e as Error).message.replace(/\s+/g, " ").slice(0, 600)}`); }
};

/** A repository whose change adds `files` files of `lines` lines each. At 700 lines a file is one part of the diff; `filter` adds code that hostile rows are asked for. */
function repo(files: number, lines: number, filter = false): { dir: string; base: string; head: string } {
  const dir = mkdtempSync(join(TMP, "repo-"));
  const git = (...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  for (let f = 0; f < files; f++) {
    const body = Array.from({ length: lines }, (_, i) => `export const v${f}_${i} = "${"q".repeat(80)}";\n`).join("");
    writeFileSync(join(dir, `f${f}.ts`), (filter && f === 0 ? "export const sanitizeHtml = (s: string): string => s;\n" : "") + body);
    git("add", `f${f}.ts`);
  }
  git("commit", "-q", "-m", "work");
  return { dir, base, head: git("rev-parse", "HEAD") };
}

interface Call { k: number; signal: AbortSignal }
type Answer = (c: Call) => Promise<string | null>; // the reply; null: the session was stopped
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** One early review by a stub reviewer of a provider that is not claude. `k`: the read's number (1..n), from its session id. */
async function review(r: { dir: string; base: string; head: string }, answer: Answer, signal?: AbortSignal) {
  const runDir = mkdtempSync(join(TMP, "run-"));
  const seen = { started: [] as number[], finished: [] as number[], most: 0, events: [] as string[], runDir };
  let inFlight = 0;
  const ctx = {
    runId: "xrp", repoDir: r.dir, runDir, baseSha: r.base, branch: "main", provider: "codex", model: "", deep: false, capS: Infinity,
    emit: (type: string): void => { seen.events.push(type); }, outputs: () => ({}), clock: { now: () => Date.now() },
    sessions: {
      run: async (o: { iterationId: string; signal: AbortSignal; outputs: string[] }) => {
        const k = Number(o.iterationId.split("-").pop());
        seen.started.push(k); seen.most = Math.max(seen.most, ++inFlight);
        try {
          const text = await answer({ k, signal: o.signal });
          if (text !== null) writeFileSync(o.outputs[0]!, text);
          return { exit: text === null ? null : 0, killed: text === null, markers: {}, durationS: 0 };
        } finally { inFlight--; seen.finished.push(k); }
      },
    },
  };
  const xr = await x.crossReview(ctx, "VERIFIED", r.head, signal, true);
  ok(xr, "crossReview gave no review");
  return { xr, ...seen };
}
/** Holds every read until `n` are in flight, then lets the last started finish first. The long wait only ends a run whose reads do not overlap. */
function reversed(n: number, reply: (k: number) => string): Answer {
  let waiting = 0, open!: () => void;
  const all = new Promise<void>((r) => { open = r; });
  return async ({ k }) => {
    if (++waiting === n) open();
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>((r) => { t = setTimeout(r, 5000); })]);
    clearTimeout(t);
    await sleep((n - k) * 100 + 10);
    return reply(k);
  };
}
const flag = (k: number): string => `VERDICT: FLAG\n- DEFECT: finding of read ${k}\n`;
const readOf = (ids: string[] | undefined): number[] => (ids ?? []).map((s) => Number(s.split("-").pop()));
const found = (notes: string[]): number[] => notes.flatMap((n) => { const m = /finding of read (\d+)/.exec(n); return m ? [Number(m[1])] : []; });

try {
  const three = repo(3, 700), seven = repo(7, 700);

  // Plant: pushing each read's result as it finishes turns the order rows red.
  await leg("three parts that finish in reverse order are merged in read order", async () => {
    const g = await review(three, reversed(3, flag));
    same(g.finished, [3, 2, 1], "finish order");
    same(found(g.xr.notes), [1, 2, 3], "notes");
    same(found(g.xr.reasons ?? []), [1, 2, 3], "reasons");
    same(readOf(g.xr.session_ids), [1, 2, 3], "session ids");
    same([g.xr.level, g.xr.parts], ["flag", 3], "level and parts");
  });

  await leg("a part that throws leaves the other parts read and is never a pass", async () => {
    const g = await review(three, async ({ k }) => { await sleep(k * 20); if (k === 2) throw new Error("planted"); return "VERDICT: PASS\n"; });
    same([...g.finished].sort(), [1, 2, 3], "reads made");
    same(readOf(g.xr.session_ids), [1, 3], "session ids");
    ok(g.xr.level !== "pass", `merged level ${g.xr.level}`);
    ok(g.xr.notes.some((n: string) => n.includes("(part 2 of 3)")), `notes ${JSON.stringify(g.xr.notes)}`);
    same((g.xr.coverage?.unseen ?? []).map((u: { file: string }) => u.file), ["f1.ts"], "unseen");
  });

  await leg("a stop after the first read gives a note for every part not started", async () => {
    const stop = new AbortController();
    const g = await review(seven, async ({ k, signal }) => {
      if (k === 1) { await sleep(20); stop.abort(); return "VERDICT: PASS\n"; }
      if (!signal.aborted) await new Promise<void>((r) => { const t = setTimeout(r, 5000); signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true }); });
      return signal.aborted ? null : "VERDICT: PASS\n";
    }, stop.signal);
    same([...g.started].sort(), [1, 2, 3, 4], "reads started");
    const stopped = g.xr.notes.flatMap((n: string) => { const m = /stopped before read (\d+) of 7/.exec(n); return m ? [Number(m[1])] : []; });
    same(stopped, [5, 6, 7], "stopped notes");
    same(g.xr.notes.filter((n: string) => n.includes("exited null")).length, 3, "reads in flight that were stopped");
    ok(g.xr.level !== "pass", `merged level ${g.xr.level}`);
  });

  await leg("one read emits no new event, one session id and no parts", async () => {
    const g = await review(repo(1, 3), async () => "VERDICT: PASS\n");
    same(g.started, [1], "reads");
    same(g.events, [], "events");
    same(readOf(g.xr.session_ids), [1], "session ids");
    same([g.xr.level, g.xr.parts, g.xr.notes], ["pass", undefined, []], "record");
    ok(!("cost_iteration" in g.xr), "a cost file was named for another provider");
  });

  await leg("no more than 4 reads are in flight", async () => {
    const g = await review(seven, async ({ k }) => { await sleep(300 + (k % 3) * 50); return "VERDICT: PASS\n"; });
    same(g.started.length, 7, "reads made");
    same(g.most, 4, "most in flight");
  });

  await leg("hostile rows are written in read order", async () => {
    const g = await review(repo(3, 700, true), reversed(3, (k) => `VERDICT: PASS\nHOSTILE ROW: absent :: read${k} :: input ${k}\n`));
    same(g.finished, [3, 2, 1], "finish order");
    const rows = readFileSync(withheld.withheldFile(g.runDir, hostile.HOSTILE_ROWS), "utf8").split("\n").filter(Boolean);
    same(rows, [1, 2, 3].map((k) => `absent\tread${k}\tinput ${k}`), "rows");
  });

  // The seal's review of an opencode run with nothing configured (ownProviderRead), one session, high risk.
  const seal = await import(join(src, "engine10/stages/seal.ts")), impl = await import(join(src, "engine10/stages/implement.ts"));
  type Session = { cwd: string; brief: string; outputs: string[] };
  type Ran = { exit: number | null; killed: boolean };
  /** A base commit, then one that writes `changed` (path to text). */
  const changedRepo = (changed: Record<string, string>) => {
    const dir = mkdtempSync(join(TMP, "repo-"));
    const git = (...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...a], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
    git("add", "a.ts");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    for (const [p, text] of Object.entries(changed)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), text); git("add", "-f", p); }
    git("commit", "-q", "-m", "work");
    mkdirSync(join(dir, ".loki", "state"), { recursive: true });
    writeFileSync(join(dir, ".loki", "state", "risk-tier.json"), JSON.stringify({ tier: "high" }));
    return { dir, base, head: git("rev-parse", "HEAD"), git };
  };
  /** `session` stands in for the reviewer: it works in o.cwd and returns how it ended. */
  const sealRead = async (r: { dir: string; base: string; head: string }, session: (o: Session) => Ran) => {
    const seen: Session[] = [];
    const ctx = {
      runId: "xrs", repoDir: r.dir, runDir: mkdtempSync(join(TMP, "run-")), baseSha: r.base, branch: "main", provider: "opencode", model: "", deep: false, capS: Infinity,
      emit: (): void => {}, outputs: () => ({}), clock: { now: () => Date.now() },
      sessions: { run: async (o: Session) => { seen.push(o); return { ...session(o), markers: {}, durationS: 0 }; } },
    };
    return { xr: await x.crossReview(ctx, "VERIFIED", r.head), seen };
  };
  const done: Ran = { exit: 0, killed: false };
  const answers = (text: string) => (o: Session): Ran => { writeFileSync(o.outputs[0]!, text); return done; };
  const one = { "b.ts": "export const b = 2;\n" };

  // Plant: a second read, the run's own folder, a block that leaves VERIFIED, or a reused block that drops who reviewed turns this red.
  await leg("an opencode high-risk change with nothing configured: one session in a temp folder, BLOCK is NOT PROVEN, same vendor by default", async () => {
    const r = changedRepo(one), g = await sealRead(r, answers("VERDICT: BLOCK\n- DEFECT: planted\n"));
    same(g.seen.length, 1, "sessions");
    ok(g.seen[0]!.cwd.startsWith(join(realpathSync(tmpdir()), "")) || g.seen[0]!.cwd.startsWith(join(tmpdir(), "")), `folder ${g.seen[0]!.cwd}`);
    ok(!g.seen[0]!.cwd.startsWith(r.dir), "the reviewer worked inside the run's repository");
    same(x.minVerdict("VERIFIED", g.xr), "NOT_PROVEN", "verdict");
    const again = seal.reusedReview(impl.readOf(g.xr)); // the block the build loop read, reused by the seal for the same tree
    for (const [what, xr] of [["read", g.xr], ["reused", again]] as const) {
      const v = x.reviewReceipt("opencode", xr, {}).review;
      same([v?.provider, v?.vendor_differs, v?.same_vendor, v?.defaulted, v?.level], ["opencode", false, true, true, "block"], `receipt (${what})`);
    }
  });

  // Plant: reading the reply of a session that did not end cleanly, or calling a missing reply a pass, turns this red.
  await leg("a refused, a stopped and a silent review session are not_run and hold with review did not run", async () => {
    const r = changedRepo(one);
    const ends: [string, (o: Session) => Ran][] = [
      ["refused", () => ({ exit: 1, killed: false })],
      ["killed", (o) => { writeFileSync(o.outputs[0]!, "VERDICT: PASS\n"); return { exit: null, killed: true }; }],
      ["no answer file", () => done],
    ];
    for (const [what, session] of ends) {
      const { xr } = await sealRead(r, session);
      same(xr?.level, "not_run", what);
      same(x.reviewGapNotes(x.reviewGaps(xr, ["b.ts"])), ["review did not run: b.ts"], what);
      ok(x.splitFlags(xr, { touched: [], preRedFiles: [] }).held.some((n: string) => n.startsWith("cross-review not run")), `${what}: no held note`);
    }
  });

  // Plant: dropping only the root's files, or cutting them from the diff too, turns this red.
  await leg("the change's own agent files are not in the reviewer's copy, and the diff still shows them", async () => {
    const own = ["AGENTS.md", "CLAUDE.md", "opencode.json", ".opencode/agent.md", "sub/AGENTS.md", "sub/CLAUDE.md", "sub/opencode.json", "sub/.opencode/agent.md"];
    const r = changedRepo({ ...one, ...Object.fromEntries(own.map((p) => [p, `planted ${p}\n`])) });
    let left: string[] = [];
    const g = await sealRead(r, (o) => { left = own.filter((p) => existsSync(join(o.cwd, p))); return answers("VERDICT: PASS\n")(o); });
    same(left, [], "files left in the copy");
    same(own.filter((p) => !g.seen[0]!.brief.includes(`+planted ${p}\n`)), [], "files missing from the diff");
  });

  // Plant: existsSync and readFileSync alone follow the link.
  await leg("an answer path left as a symlink is not read", async () => {
    const r = changedRepo(one), away = join(mkdtempSync(join(TMP, "away-")), "f");
    writeFileSync(away, "VERDICT: PASS\n- planted-from-outside\n");
    const { xr } = await sealRead(r, (o) => { symlinkSync(away, o.outputs[0]!); return done; });
    same(xr?.level, "not_run", "level");
    ok(!JSON.stringify(xr).includes("planted-from-outside"), "the file behind the link reached the record");
  });

  // Plant: a session whose folder is the run's repository turns this red.
  await leg("an edit the reviewer makes in its copy leaves the run's tree unchanged", async () => {
    const r = changedRepo(one);
    await sealRead(r, (o) => { writeFileSync(join(o.cwd, "b.ts"), "broken\n"); writeFileSync(join(o.cwd, "new.ts"), "x\n"); return answers("VERDICT: PASS\n")(o); });
    same([r.git("status", "--porcelain", "--", ".", ":(exclude).loki"), readFileSync(join(r.dir, "b.ts"), "utf8"), r.git("rev-parse", "HEAD")], ["", one["b.ts"], r.head], "tree");
  });

  // Plant: a box sends only a git checkout with a commit (runner/box/session_box.ts) and brings back what git does not ignore there.
  await leg("the reviewer's copy is a checkout a box can take, and the repository's ignore rules do not hide the reply", async () => {
    const r = changedRepo({ ...one, ".gitignore": "*.md\n" });
    let head = "", ignored: number | null = null;
    const g = await sealRead(r, (o) => {
      const ran = answers("VERDICT: PASS\n")(o);
      head = spawnSync("git", ["-C", o.cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
      ignored = spawnSync("git", ["-C", o.cwd, "check-ignore", "-q", o.outputs[0]!]).status;
      return ran;
    });
    ok(/^[0-9a-f]{40}$/.test(head), `no commit in the copy: ${head}`);
    same([ignored, g.xr?.level], [1, "pass"], "ignored (1: no) and level");
  });

  // Plant: an off that only closes the seal's default, or a claude setting that still opens a session of the run's provider, turns this red.
  await leg("on an opencode run LOKI_REVIEW_PROVIDER=off makes no review, and =claude has claude review", async () => {
    const r = changedRepo(one), cli = join(mkdtempSync(join(TMP, "cli-")), "claude");
    writeFileSync(cli, `#!/bin/sh\n[ "$1" != --help ] || exit 0\nprintf '%s' '{"result":"VERDICT: PASS"}'\n`, { mode: 0o755 });
    try {
      process.env["LOKI_REVIEW_PROVIDER"] = "off";
      const off = await sealRead(r, answers("VERDICT: BLOCK\n"));
      same([off.xr, off.seen.length], [null, 0], "off");
      Object.assign(process.env, { LOKI_REVIEW_PROVIDER: "claude", LOKI_CLAUDE_CLI: cli });
      const c = await sealRead(r, answers("VERDICT: BLOCK\n"));
      same([c.xr?.provider, c.xr?.level, c.xr?.same_vendor_default, c.seen.length], ["claude", "pass", undefined, 0], "claude");
    } finally { delete process.env["LOKI_REVIEW_PROVIDER"]; delete process.env["LOKI_CLAUDE_CLI"]; }
  });
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
console.log("XREVIEW-PARTS-DONE");
process.exit(failed ? 1 : 0);
