import "./home-guard.ts";
// Driver for the scorecard (loki-ts/src/metrics/scorecard.ts, #1015 and #772), run by tests/min/outcome-metrics.sh. Hermetic: a throwaway HOME, one
// throwaway repository with a made-up history and record, no gh call. Prints "PASS <leg>" or "FAIL <leg>: <why>".
// Usage: HOME=<tmp>/home bun scorecard.ts <repo root> <tmp dir>
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, T] = process.argv.slice(2) as [string, string];
if (!process.env["HOME"]!.startsWith(T)) {
  console.log("FAIL home guard");
  process.exit(1);
}
process.env["LOKI_RECORD_LOOKUP"] = "0";
const src = (p: string): string => join(ROOT, "loki-ts/src", p);
const sc = await import(src("metrics/scorecard.ts"));
const rr = await import(src("util/repo_record.ts"));
const lines: string[] = [];
const leg = async (name: string, f: () => void | Promise<void>): Promise<void> => {
  try {
    await f();
    lines.push(`PASS ${name}`);
  } catch (e) {
    lines.push(`FAIL ${name}: ${(e as Error).message.slice(0, 600)}`);
  }
};
const eq = (a: unknown, b: unknown, what: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);
};
const yes = (c: unknown, what: string): void => {
  if (!c) throw new Error(what);
};

await leg("SC1 the upper bound is the exact one-sided 95% bound: 0 of 150 is 1.98%, 0 of 30 is 9.50%, 3 of 300 is 2.56% and 0 of 60 is 4.87%", () => {
  const pct = (k: number, n: number): string => (sc.upperBound(k, n) * 100).toFixed(2);
  eq([pct(0, 150), pct(0, 30), pct(3, 300), pct(0, 60), sc.upperBound(0, 0), sc.upperBound(5, 5)], ["1.98", "9.50", "2.56", "4.87", 1, 1], "bounds");
});
await leg("SC2 'not shown worse' is said only when the bound is at or below the human rate and that rate comes from enough changes", () => {
  const say = (k: number, n: number, hk: number, hn: number) => sc.compared({ reverted: k, merged: n }, { reverted: hk, merged: hn });
  eq([say(0, 150, 4, 200).not_shown_worse, say(0, 150, 4, 200).say], [true, "not shown worse than the human baseline"], "0 of 150 beside 2%");
  eq([say(0, 140, 4, 200).not_shown_worse, say(0, 30, 4, 200).not_shown_worse, say(1, 150, 4, 200).not_shown_worse], [false, false, false], "the bound is above 2%");
  eq(say(0, 150, 2, 99).not_shown_worse, false, "99 changes by people");
  eq(say(0, 0, 4, 200).say, "nothing is shown yet: no merged change is old enough to count", "none");
  yes(!say(0, 30, 4, 200).say.includes("not shown worse"), "the sentence is never written before the bound supports it");
});

// ---------- one repository with history ----------
// Today, not a fixed day: the CLI legs here and OUT3 in outcome-metrics.sh read the real clock, so what is young must stay young.
const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / DAY) * DAY);
const ago = (days: number, h = 0): string => new Date(NOW.getTime() - days * DAY + h * 3_600_000).toISOString().replace(".000Z", "Z");
const dir = join(T, "score");
mkdirSync(dir, { recursive: true });
let day = 1;
const git = (when: string, ...args: string[]): string => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (path: string, message: string, when = `2026-11-${String(day++).padStart(2, "0")}T10:00:00Z`): string => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), `${message} ${when}\n`);
  git(when, "add", path);
  git(when, "commit", "-qm", message);
  return git(when, "rev-parse", "HEAD");
};
git("2026-10-01T00:00:00Z", "init", "-q", "-b", "main");
git("2026-10-01T00:00:00Z", "remote", "add", "origin", "https://github.com/acme/score.git");
commit("README.md", "start", "2026-10-01T00:00:00Z");
const record = rr.repoRecord(dir).dir as string;

interface Seed { id: string; path: string; label: string; state?: string; edit?: string; reverted?: boolean; usd?: number | null; asks?: number[]; merged?: string; after?: boolean; unread?: boolean; failedAfter?: boolean; issue?: number }
let pr = 0;
/** One change Loki made: its commit, its run, its copied log and receipt, and what became of its pull request. */
const seed = (s: Seed): string => {
  const base = git("2026-10-01T00:00:00Z", "rev-parse", "HEAD");
  const sha = commit(s.path, `loki ${s.id}`);
  const url = `https://github.com/acme/score/pull/${++pr}`;
  const copy = join(record, "runs", s.id);
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "receipt.json"), JSON.stringify({ base_sha: base, head_sha: sha }));
  const ev: string[] = [];
  const add = (type: string, ts: string, data: object): void => void ev.push(JSON.stringify({ v: 1, seq: ev.length, ts, run: s.id, type, stage: null, data }));
  add("run.started", "2026-11-01T10:00:00.000Z", {});
  let t = Date.parse("2026-11-01T10:10:00Z");
  for (const minutes of s.asks ?? []) {
    add("run.completed", new Date(t).toISOString(), { verdict: "SPEC_CONFLICT" });
    t += minutes * 60_000;
    add("run.resumed", new Date(t).toISOString(), { answered: true });
  }
  add("run.completed", new Date(t + 60_000).toISOString(), { verdict: s.label, ...(s.usd === null ? {} : { cost_usd: s.usd ?? 1 }) });
  writeFileSync(join(copy, "events.jsonl"), `${ev.join("\n")}\n`);
  rr.appendRun(record, { ev: "start", run_id: s.id, host_id: "h", source_id: "0123456789abcdef", path: dir, kind: "user", issue: s.issue ?? null, branch: "b", started_at: "2026-11-01T10:00:00Z" });
  rr.appendRun(record, { ev: "end", run_id: s.id, host_id: "h", ended_at: "2026-11-01T11:00:00Z", verdict: s.label, pr_url: url, pushed: true, worktree: "none", kept_reason: null, copy: `runs/${s.id}` });
  if (s.unread) return sha;
  const state = s.state ?? "merged";
  const merged_at = state === "merged" ? s.merged ?? "2026-11-02T00:00:00Z" : null;
  rr.appendOutcome(record, {
    v: 1, run_id: s.id, pr_url: url, read_at: NOW.toISOString(), verdict: s.label, state, merged_at, delivered_head: sha, final_head: sha,
    edit: { kind: s.edit ?? "as-delivered", commits: s.edit === "edited" ? 1 : 0, base_merges: 0, files: 0, added: 0, deleted: 0, names: [] }, reverted: state === "merged" ? (s.reverted ? { sha: "f".repeat(40) } : false) : null, checks: null,
    review: { others: 1, approvals: 1, asked: 0, rounds: 0, own: 0, open_minutes: 60 }, later_fix: false,
    merge_sha: state === "merged" ? sha : null, merge_checks: state === "merged" ? { sha, passed: 1, failed: s.failedAfter ? 1 : 0, pending: 0, other: 0 } : null,
    after_deploy: s.after ? [{ kind: "rollback", at: "2026-11-20T00:00:00Z", id: "ship-x", environment: "production", commit: sha, link: null }] : [],
  });
  return sha;
};
seed({ id: "r01", path: "src/a.js", label: "VERIFIED", usd: 2, asks: [10] });
seed({ id: "r02", path: "src/b.js", label: "VERIFIED", usd: 2, reverted: true });
seed({ id: "r03", path: "src/c.js", label: "VERIFIED", usd: 2, after: true, failedAfter: true });
seed({ id: "r04", path: "src/d.js", label: "PARTIAL", usd: 2, asks: [30, 50] }); // sealed before 12.1.0: counted with r05
seed({ id: "r05", path: "src/e.js", label: "NOT_PROVEN", usd: 2, edit: "edited" });
seed({ id: "r06", path: "docs/f.md", label: "VERIFIED", usd: 1 });
seed({ id: "r07", path: "docs/g.md", label: "VERIFIED", usd: 1, merged: ago(6) });
seed({ id: "r08", path: "docs/h.md", label: "VERIFIED", usd: null, state: "closed" });
seed({ id: "r09", path: "src/i.js", label: "VERIFIED", state: "open" });
seed({ id: "r10", path: "src/j.js", label: "VERIFIED", unread: true });
commit("src/squashed.js", "Loki's change, squashed by the host (#10)");
const human = commit("src/person.js", "a person's change (#90)");
commit("docs/person.md", "a person's document");
commit("src/person.js", `Revert "a person's change (#90)"\n\nThis reverts commit ${human}.`);
commit("src/young.js", "too young to judge", ago(3));
const young = commit("src/young2.js", "young and taken back", ago(3, 1));
commit("src/young2.js", `Revert "young and taken back"\n\nThis reverts commit ${young}.`, ago(3, 2));
const card = await sc.scorecard(dir, process.env, NOW);
const line = (c: string) => card.lines.find((l: { category: string }) => l.category === c);

await leg("SC3 per kind and label: merged as delivered, edited, not merged, reverted, failed after the merge, rolled back, stayed and too early are each counted once", () => {
  eq(card.lines.map((l: { category: string; closed: number }) => [l.category, l.closed]), [["all", 8], ["code", 5], ["docs", 3]], "kinds");
  eq(line("code").labels.VERIFIED, { closed: 3, as_delivered: 3, edited: 0, closed_unmerged: 0, reverted: 1, failed_after_merge: 1, after_deploy: 1, stayed: 1, too_early: 0 }, "code VERIFIED");
  eq(line("docs").labels.VERIFIED, { closed: 3, as_delivered: 2, edited: 0, closed_unmerged: 1, reverted: 0, failed_after_merge: 0, after_deploy: 0, stayed: 1, too_early: 1 }, "docs VERIFIED");
  eq([line("code").stayed, line("docs").stayed], [{ n: 3, of: 5, rate: 0.6 }, { n: 1, of: 2, rate: 0.5 }], "stayed");
});
await leg("SC4 a wrong hold is a held change people merged as delivered and that stayed; one they edited first is not", () => {
  eq(line("code").wrong_holds, { n: 1, of: 2 }, "wrong holds");
});
await leg("SC5 cost per change merged as delivered that stayed is the settled money over those, and is not measured when a settled change has no cost", () => {
  eq([line("code").cost_per_kept_usd, line("docs").cost_per_kept_usd, line("docs").unpriced], [5, null, 1], "cost");
});
await leg("SC5b work that delivered nothing is in the cost per kept change of all changes, and unmeasured work leaves it unsaid", () => {
  const rows = card.rows.filter((r: { category: string }) => r.category === "code"), at = (lost: number | null) => sc.cardLine("all", rows, [], [], lost).cost_per_kept_usd;
  eq([at(4) - at(0), at(null), sc.cardLine("code", rows, [], [], 4).cost_per_kept_usd], [2, null, at(0)], "lost");
});
// planted fault: PICKS.kept counts an edited change (kept drops `edited === false`): SC-K1 goes red
await leg("SC-K1 kept and settled on the made-up history: the edited one and the taken back ones are settled and not kept, the young one is neither", () => {
  eq([line("all").kept, line("code").kept, line("docs").kept], [
    { n: 3, of: 7, text: "Not enough yet: 3 of 7 settled (10 are needed)" },
    { n: 2, of: 5, text: "Not enough yet: 2 of 5 settled (10 are needed)" },
    { n: 1, of: 2, text: "Not enough yet: 1 of 2 settled (10 are needed)" },
  ], "kept");
});
// planted fault: PICKS.kept drops the grade: SC-K2 goes red
await leg("SC-K2 a card of merges whose reviews were not read keeps none, counts them apart and holds no wrong hold", () => {
  const rows = [1, 2, 3].map((n) => ({ run_id: `u${n}`, pr_url: `https://github.com/acme/score/pull/${90 + n}`, label: "PARTIAL", category: "code", stayed: true, usd: 1, asks: 0, answer_minutes: [],
    outcome: { v: 1, state: "merged", verdict: "PARTIAL", reverted: false, checks: null, edit: { kind: "as-delivered", commits: 0, base_merges: 0 } } }));
  const l = sc.cardLine("code", rows as any, [], []);
  eq([l.kept.n, l.reviews_not_read, l.unreviewed, l.wrong_holds.n], [0, 3, 0, 0], "unread");
  const none = sc.cardLine("code", rows.map((r) => ({ ...r, outcome: { ...r.outcome, review: { others: 0 } } })) as any, [], []);
  eq([none.kept.n, none.unreviewed], [0, 3], "not reviewed");
});
// planted fault: cardParts keeps `since` null with no row (people = []): SC-P1 goes red
await leg("SC-P1 with no Loki row the card shows people's record of 180 days, marked as people's, and counts none of it as Loki's", async () => {
  const at2 = join(T, "cold");
  mkdirSync(at2, { recursive: true });
  const g = (when: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: at2, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } }).stdout.trim();
  g("2026-01-01T00:00:00Z", "init", "-q", "-b", "main");
  g("2026-01-01T00:00:00Z", "remote", "add", "origin", "https://github.com/acme/cold.git");
  for (const [when, msg] of [["2026-02-01T00:00:00Z", "too long ago"], ["2026-09-01T00:00:00Z", "a change"], ["2026-10-01T00:00:00Z", "another"]] as const) {
    writeFileSync(join(at2, "a.js"), `${msg}\n`);
    g(when, "add", "a.js");
    g(when, "commit", "-qm", msg);
  }
  const cold = await sc.scorecard(at2, process.env, new Date("2026-12-21T00:00:00Z")); // its own clock: the history above and the expected day are fixed
  eq([cold.closed, cold.lines, cold.people_record.merged, cold.people_record.reverted, cold.people_record.since.slice(0, 10)], [0, [], 2, 0, "2026-06-24"], "cold card");
  const text = sc.renderScorecard(cold);
  yes(text.includes("people's own record, not Loki's") && text.includes("Nothing of Loki's has settled here yet."), text);
});
await leg("SC6 questions per change and the median minutes to an answer come from the runs' own logs", () => {
  eq([line("code").asks_per_change, line("code").minutes_to_answer, line("docs").minutes_to_answer], [0.6, 30, null], "asks");
});
await leg("SC7 the human baseline leaves out Loki's changes, the reverts themselves and changes too young to judge", () => {
  eq([line("all").revert.human, line("code").revert.human], [{ reverted: 1, merged: 2, rate: 0.5 }, { reverted: 1, merged: 1, rate: 1 }], "people");
  eq(line("code").revert.loki.reverted, 1, "Loki's");
  eq(line("code").revert.not_shown_worse, false, "one change by a person supports nothing");
});
await leg("SC8 what was not read is shown: open and unread pull requests are counted apart, never as good", () => {
  eq([card.closed, card.open, card.outcomes_read], [8, 1, { n: 8, of: 9, rate: 0.8889 }], "coverage");
});
await leg("SC12 a revert counts against people only as it would against Loki: within the same days, for the one change it names, and young changes are left out whole", () => {
  const at2 = join(T, "people");
  mkdirSync(at2, { recursive: true });
  const g = (when: string, message: string): string => {
    const env = { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
    const run = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: at2, encoding: "utf8", env }).stdout.trim();
    if (message === "init") return run("init", "-q", "-b", "main");
    writeFileSync(join(at2, "a.js"), `${message} ${when}\n`);
    run("add", "a.js");
    run("commit", "-qm", message);
    return run("rev-parse", "HEAD");
  };
  g("2026-09-01T00:00:00Z", "init");
  for (const d of ["01", "02", "03"]) g(`2026-09-${d}T00:00:00Z`, "Bump the packages");
  g("2026-09-04T00:00:00Z", 'Revert "Bump the packages"');
  const late = g("2026-09-05T00:00:00Z", "reverted long after");
  g("2026-10-20T00:00:00Z", `Revert "reverted long after"\n\nThis reverts commit ${late}.`);
  const got = sc.humanChanges(at2, "2026-08-01T00:00:00Z", { shas: new Set(), prs: new Set() });
  eq(got.map((h: { at: string; reverted: boolean }) => [h.at.slice(5, 10), h.reverted]), [["09-05", false], ["09-03", true], ["09-02", false], ["09-01", false]], "which were reverted");
});
const cli = (...argv: string[]) => spawnSync("bash", [join(ROOT, "bin/loki"), ...argv], { cwd: dir, encoding: "utf8", env: process.env });
await leg("SC9 loki report scorecard prints it, --json holds the same numbers, --sample lists closed changes with their links", () => {
  const j = cli("report", "scorecard", "--no-refresh", "--json");
  eq([j.status, JSON.parse(j.stdout)[0].closed], [0, 8], j.stderr);
  const text = cli("report", "scorecard", "--no-refresh").stdout;
  yes(text.includes("Outcomes read: 8 of 9 (89%)") && text.includes("wrong holds: 1 of 2") && !text.includes("not shown worse"), text);
  const rows = cli("report", "scorecard", "--no-refresh", "--sample", "3").stdout.trim().split("\n");
  yes(rows.length === 3 && rows.every((r) => r.startsWith("https://github.com/acme/score/pull/")), rows.join(" | "));
});
await leg("SC10 the four reports it replaces are gone and each names the scorecard", () => {
  for (const argv of [["kpis"], ["report", "kpis"], ["report", "session"], ["stats"], ["outcomes"]]) {
    const r = cli(...argv);
    eq([r.status, r.stdout, r.stderr.includes("loki report scorecard")], [2, "", true], argv.join(" "));
  }
  const t = cli("trust");
  eq([t.status, t.stdout, t.stderr.includes("loki merge policy")], [2, "", true], "trust");
});
await leg("SC11 the merge policy shows each kind's record, and a kind the policy file names with no person's allow needs a reviewer, on the scorecard too", () => {
  mkdirSync(join(dir, ".loki"), { recursive: true });
  writeFileSync(join(dir, ".loki", "policies.json"), JSON.stringify({ production: { merge_without_review: ["docs"] } }));
  const r = cli("merge", "policy");
  yes(r.status === 0 && /docs needs a reviewer: the policy file names it, but no person allowed it here\. \d+ of the 10 settled/.test(r.stdout) && /schema always needs a reviewer/.test(r.stdout), r.stdout + r.stderr);
  yes(!cli("report", "scorecard", "--no-refresh").stdout.includes("allowed to merge without a reviewer"), "the scorecard says allowed only after a person's allow"); // plant: read the policy file alone
});

await leg("SC13 compare each team's deliveries only with its own frozen baseline", () => {
  const m = 60_000;
  const scope = { team: "A", repo: "app", risk: "high", from: 10 * m, split: 20 * m, until: 30 * m };
  const row = (team: string, at: number, lead: number, failed: boolean) => ({
    team, repo: "app", risk: "high", id: String(at), started: (at - lead) * m, deployed: at * m,
    failed, rework: failed, incident_at: failed ? (at + 1) * m : null, verified_recovery: failed ? (at + 3) * m : null,
  });
  const rows = [row("A", 10, 6, true), row("B", 10, 2, false), row("A", 20, 2, false),
    { ...row("B", 20, 6, true), verified_recovery: null }, row("A", 30, 9, true)];
  const a = sc.compareDelivery("A", scope, rows);
  const b = sc.compareDelivery("B", { ...scope, team: "B" }, rows);
  eq(a.delta, { delivery_minutes: -4, failures: -1, recovery_minutes: null, rework: -1 }, "A");
  eq(b.delta, { delivery_minutes: 4, failures: 1, recovery_minutes: null, rework: 1 }, "B");
  eq(a.baseline.recovery_minutes, { of: 1, missing: 0, value: 2 }, "verified");
  eq(b.current.recovery_minutes, { of: 0, missing: 1, value: null }, "unfinished");
  eq(b.current.failures, { n: 1, of: 1, missing: 0, value: 1 }, "unfinished still failed");
  eq(sc.compareDelivery("B", scope, rows), null, "foreign team");
  eq(sc.compareDelivery("A", { ...scope, split: 19 * m }, rows), null, "unequal periods");
  const unmatched = sc.compareDelivery("A", scope, [
    { ...row("A", 10, 6, true), repo: "other" }, { ...row("A", 11, 6, true), risk: "low" },
    row("A", 9, 6, true), row("B", 10, 6, true), { ...row("A", 20, 2, false), rework: null },
  ]);
  eq(unmatched.baseline.deployments, 0, "no substitute baseline");
  eq(unmatched.current.rework, { n: 0, of: 0, missing: 1, value: null }, "unread");
  eq(unmatched.delta, { delivery_minutes: null, failures: null, recovery_minutes: null, rework: null }, "no claim");
  const mixed = sc.compareDelivery("A", scope, [
    row("A", 10, 6, true), row("A", 20, 2, true), row("A", 27, 2, true),
  ]);
  eq(mixed.current.recovery_minutes, { of: 1, missing: 1, value: 2 }, "verification at cutoff excluded");
  eq(mixed.delta.recovery_minutes, null, "partial recovery evidence");
  scope.team = "B";
  yes(Object.isFrozen(a.cohort) && a.cohort.team === "A", "scope fixed at replay");
});

await leg("SC14 two pull requests of one issue count each run once, in its own row", async () => {
  seed({ id: "r11", path: "src/k.js", label: "VERIFIED", usd: 3, asks: [10], state: "closed", issue: 7 });
  seed({ id: "r12", path: "src/l.js", label: "VERIFIED", usd: 5, issue: 7 });
  const rows = (await sc.cardRows(dir, process.env, NOW))!.rows;
  eq(["r11", "r12"].map((id) => { const r = rows.find((x: { run_id: string }) => x.run_id === id)!; return [r.usd, r.asks]; }), [[3, 1], [5, 0]], "usd and asks per row");
});

await leg("SC15 each check is told by what became of the changes it passed: fail then pass counts one pull request, a renamed check is two rows, under the minimum nothing is claimed", () => {
  const url = (n: number): string => `https://github.com/acme/score/pull/${n}`;
  const row = (n: number, more: object = {}, outcome: object = {}) => ({ run_id: `c${n}`, pr_url: url(n), category: "fix", stayed: true, outcome: { state: "merged", merged_at: "2026-11-01T00:00:00Z", read_at: "2026-12-20T00:00:00Z", reverted: false, edit: { kind: "as-delivered", commits: 0, base_merges: 0 }, review: { others: 1 }, later_fix: false, verdict: "VERIFIED", checks: null, ...outcome }, ...more });
  const run = (id: string, n: number, name: string, result: string, seconds: number | null = 2) => ({ run_id: id, pr: `github.com/acme/score#${n}`, at: id, name, result, seconds });
  const ten = Array.from({ length: 10 }, (_, i) => i + 1), rows = ten.map((n) => row(n));
  const quiet = ten.map((n) => run(`c${n}`, n, "lint", "pass"));
  const one = (runs: object[], r: object[] = rows) => sc.checkValues(r, runs)[0];
  eq([one(quiet).say, one(quiet).stood], ["Passed on all 10 merged changes it was counted on; 20 seconds measured over 10 runs. No failure in the final receipt of any pull request run; failures repaired inside a run are not counted.", 10], "no failure in a final receipt");
  const shut = [11, 12, 13, 14, 15], more = one([...quiet, ...shut.map((n) => run(`c${n}`, n, "lint", "pass"))], [...rows, ...shut.map((n) => row(n, {}, { state: "closed" }))]);
  yes(more.say.startsWith("Passed on all 10 merged changes it was counted on; 30 seconds measured over 15 runs."), more.say);
  eq(one(ten.map((n) => run(`c${n}`, n, "lint", "pass", null))).say.includes("no time measured"), true, "no time is not 0 seconds");
  eq(one(quiet.slice(0, 9)).say, "Not enough yet: 9 of 10 changes", "under the minimum");
  const fixed = one([run("b1", 1, "lint", "fail"), run("b2", 1, "lint", "fail"), ...quiet]);
  eq([fixed.told_apart, fixed.failed, fixed.runs], [1, 2, 12], "fail then pass on one pull request counts once");
  eq(one([...quiet, run("c11", 11, "lint", "fail")], [...rows, row(11, {}, { state: "closed" })]).told_apart, 1, "failed and closed without a merge");
  const back = one(quiet, [row(1, { stayed: false, category: "unknown" }, { reverted: { sha: "f" } }), ...rows.slice(1)]);
  eq([back.taken_back, back.stood, back.say], [1, 9, "A pass did not hold on 1 of 10 merged changes (kind not read)."], "taken back");
  eq(one(quiet, [row(1, { stayed: null }), ...rows.slice(1)]).too_early, 1, "too early");
  eq(sc.checkValues(rows, [run("c1", 1, "old-name", "pass"), run("c2", 2, "new-name", "pass")]).map((v: { name: string }) => v.name), ["new-name", "old-name"], "a renamed check is two rows");
  eq(sc.checkValues(rows, []), [], "no receipt, no row");
  const card = { ...sc.cardOf({ repo: "github.com/acme/score", rows: [], people: [], unread: 0, open: 0, merge_without_review: [] }) };
  yes(!sc.renderScorecard(card).includes("Checks, by"), "no record prints the card as before");
  const page = sc.scorecardPage([{ ...card, rows: [], checks: { rows: sc.checkValues(rows, ten.map((n) => run(`c${n}`, n, "vitest:test/private-thing.test.ts", "pass"))), receipts_read: 10, receipts_not_read: 0, complete: true } }]);
  yes(page.includes("- One check: Passed on all 10 merged changes") && !page.includes("private-thing"), page);
  const said = sc.renderScorecard({ ...card, checks: { rows: [], receipts_read: 0, receipts_not_read: 2, complete: false } });
  yes(said.includes("2 receipts were not read, so they are not counted.") && said.includes("The run record is not complete, so checks may be missing."), said);
});

console.log(lines.join("\n"));
process.exit(lines.some((l) => l.startsWith("FAIL")) ? 1 : 0);
