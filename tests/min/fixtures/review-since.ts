import "./home-guard.ts";
// Driver for "a later review reads only what moved" (engine10/review_since.ts, pr_body.ts sinceSection). Its own file: no fixture reads a continue record's
// review. Prints "PASS <leg>" or "FAIL <leg>: <why>". No model, no server, no network. Usage: HOME=<throwaway> bun review-since.ts <repo root>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const ROOT = process.argv[2]!;
const src = join(ROOT, "loki-ts/src/engine10");
const rs = await import(join(src, "review_since.ts")), body = await import(join(src, "pr_body.ts"));

const out: string[] = [];
const leg = (name: string, f: () => void | Promise<void>) => Promise.resolve().then(f).then(() => out.push(`PASS ${name}`), (e: Error) => out.push(`FAIL ${name}: ${e.message}`));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };

const holds = { reviewed: { level: "pass", by_model: true }, signed: true, same_asks: true, same_reviewer: true, base_then: "a", base_now: "a", base_merged: false, under: true, risk_then: "medium", risk_now: "medium", protected: [] };
const why = (o: Record<string, unknown>): string => { const a = rs.movedRule({ ...holds, ...o }); return a.read === "since" ? "since" : a.why; };

// Plant: movedRule answering "since" for a moved base turns W1 red.
await leg("W1: each reason reads the whole change; only when none holds is the read of what moved", () => {
  ok(why({}) === "since", why({}));
  ok(why({ reviewed: null }) === "no_earlier_review", "no review");
  ok(why({ signed: false }) === "not_readable", "a record whose signature does not hold");
  ok(why({ same_asks: false }) === "asks_changed", "asks");
  ok(why({ same_reviewer: false }) === "other_reviewer", "reviewer");
  ok(why({ base_now: "b" }) === "base_moved", "base");
  ok(why({ base_merged: true }) === "base_moved", "base merged");
  ok(why({ under: false }) === "commit_gone", "gone");
  ok(why({ under: null }) === "commit_gone", "git cannot say");
  ok(why({ risk_now: "high" }) === "risk_up", "risk");
  ok(why({ risk_now: null }) === "not_readable", "unread risk");
  ok(why({ protected: ["package.json"] }) === "protected_file", "protected");
  ok(why({ reviewed: { level: "flag", by_model: true } }) === "earlier_findings", "flag");
  ok(why({ reviewed: { level: "block", by_model: true } }) === "earlier_findings", "block");
});

await leg("W2: with no continue.json the whole change is read once and no event is written", async () => {
  const dir = mkdtempSync(join(tmpdir(), "review-since-"));
  const events: string[] = [], asked: unknown[] = [];
  try {
    const ctx = { runDir: dir, repoDir: dir, baseSha: "a".repeat(40), emit: (t: string) => events.push(t) };
    await rs.firstRead(ctx, "tree", async (f: unknown) => { asked.push(f); return null; });
    ok(asked.length === 1 && asked[0] === undefined, `reads: ${asked.length}`);
    ok((await rs.reviewSince(ctx)) === null && events.length === 0, events.join(","));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await leg("W3: the pull request says how much was read and lists each finding nobody touched", () => {
  const s = body.sinceSection([{ type: "review.moved", data: { say: "This review read the whole change again: the base moved.", untouched: ["the retry is never cleared", "a second one"] } }]);
  ok(s?.text.startsWith("This review read the whole change again: the base moved."), s?.text);
  ok((s.text.match(/^- Still open, nobody touched its lines since the last review: /gm) ?? []).length === 2, s.text);
  ok(body.sinceSection([]) === null, "no event, no section");
});

console.log(out.join("\n"));
