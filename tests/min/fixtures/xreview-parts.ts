import "./home-guard.ts";
// Driver for the reads of a parted cross review (engine10/stages/xreview.ts): run side by side, merged in read order. A new file: no fixture covers the parts
// loop. The reviewer is a stub session of a non-claude provider. Prints "PASS <leg>" or "FAIL <leg>: <why>", then XREVIEW-PARTS-DONE. No model, no server,
// no network. Usage: HOME=<throwaway> bun xreview-parts.ts <repo root>
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2]!;
const src = join(ROOT, "loki-ts/src");
const x = await import(join(src, "engine10/stages/xreview.ts")), withheld = await import(join(src, "util/withheld.ts")), hostile = await import(join(src, "features/hostile_input.ts"));
for (const k of ["LOKI_REVIEW_PROVIDER", "LOKI_E10_DEFAULT_BUDGETS", "LOKI_E10_REVIEW_BOX_S"]) delete process.env[k];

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
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
console.log("XREVIEW-PARTS-DONE");
process.exit(failed ? 1 : 0);
