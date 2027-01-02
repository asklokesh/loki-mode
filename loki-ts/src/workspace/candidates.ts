// Cross-candidate ranking belongs here, separate from the verdict on a single before/after replay.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { relative, isAbsolute, sep } from "node:path";
import { safeGitSpawn } from "../util/safe_git.ts";
import { readStableEvidence, runComparison } from "./replay.ts";

type Snapshot = { dirs: Record<string, string>; revisions: (string | null)[][] };
type Options = {
  raw: string; read: () => string; before: string; probe: string; candidates: Map<string, string>;
  expect: string | undefined; snapshot: (root: string) => Snapshot;
};
const sha = (input: string) => createHash("sha256").update(input).digest("hex");

function git(dir: string, args: string[]) {
  const result = safeGitSpawn(dir, ["--no-replace-objects", ...args], {
    encoding: "utf8", env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 16 * 1024 * 1024, timeout: 30000,
  });
  if (result.status !== 0 || result.error) throw new Error("Cannot compare local Git histories. Every candidate must descend from the baseline with history available.");
  return result.stdout;
}

function versions(s: Snapshot) {
  return Object.entries(s.dirs).map(([repo, dir]) => {
    const head = s.revisions.find(r => r[0] === repo)?.[1];
    if (!head) throw new Error("Missing checkout revision for " + repo);
    // One inventory covers the index and all untracked entries, including ignored files.
    const index = git(dir, ["ls-files", "--cached", "--others", "--directory", "--no-empty-directory", "-v", "--stage", "-z"]).split("\0");
    if (index.some(line => line && !/^H 100(644|755) [a-f0-9]+ 0\t/.test(line)))
      throw new Error("Use only tracked regular files without untracked or ignored entries in " + repo);
    return { repo, head, tree: git(dir, ["rev-parse", head + "^{tree}"]).trim() };
  });
}

function measure(base: ReturnType<typeof versions>, candidate: ReturnType<typeof versions>, dirs: Snapshot["dirs"]) {
  const changes = [];
  let lines = 0, files = 0;
  for (const { repo, head, tree } of candidate) {
    const prior = base.find(r => r.repo === repo)!;
    if (prior.head === head) continue;
    const dir = dirs[repo]!;
    git(dir, ["merge-base", "--is-ancestor", prior.head, head]);
    const diff = git(dir, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv",
      "--diff-algorithm=myers", "--ignore-submodules=none", prior.head, head, "--"]);
    const paths = diff.split("\0").filter(Boolean).map(line => {
      const row = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(line);
      if (!row || row[3]!.includes("\ufffd")) throw new Error("Cannot rank binary or unreadable changes in " + repo);
      const added = Number(row[1]), removed = Number(row[2]);
      if (!added && !removed) throw new Error("Cannot rank mode-only or empty file changes in " + repo);
      lines += added + removed;
      if (++files > 1000) throw new Error("Compare at most 1000 changed files per candidate.");
      return { path: row[3], added, removed };
    });
    if (prior.tree !== tree && !paths.length) throw new Error("Unmeasured tree change in " + repo);
    if (paths.length) changes.push({ repo, before: prior.head, after: head, paths });
  }
  return { lines, files, repositories: changes.length, changes };
}

export async function compareCandidates(options: Options) {
  const { before, probe, candidates, read, raw, snapshot, expect } = options;
  const script = readStableEvidence(probe);
  if (!isAbsolute(probe) || realpathSync(probe) !== probe) throw new Error("Use the canonical absolute path to the operator check, without symlinks.");
  const checkout = (root: string) => {
    const state = snapshot(root);
    for (const dir of Object.values(state.dirs)) {
      const rel = relative(dir, probe);
      if (rel !== ".." && !rel.startsWith(".." + sep)) throw new Error("Keep the operator check outside every candidate.");
    }
    return { root, state, commits: versions(state) };
  };
  const original = checkout(before);
  const seen = new Set<string>();
  const rows = Array.from(candidates.keys()).sort().map(name => {
    const input = checkout(candidates.get(name)!);
    const paths = JSON.stringify(input.state.dirs);
    if (seen.has(paths)) throw new Error("Use separate checkout sets for each candidate.");
    seen.add(paths);
    return { name, input, size: measure(original.commits, input.commits, input.state.dirs) };
  });
  const runtime = { platform: process.platform, arch: process.arch, bun: Bun.version, shell: "/bin/sh", path: "/usr/bin:/bin" };
  const inputs = { config: sha(raw), probe: sha(script), runtime, baseline: original.commits,
    candidates: rows.map(({ name, input, size }) => ({ name, commits: input.commits, size })) };
  const digest = sha(JSON.stringify(inputs));
  if (expect !== undefined && digest !== expect) throw new Error("Comparison inputs changed. Review the current inputs.");
  const check = (saved: typeof original) => {
    if (read() !== raw || readStableEvidence(probe) !== script ||
        JSON.stringify(checkout(saved.root)) !== JSON.stringify(saved))
      throw new Error("A comparison input changed. No selection is current.");
  };
  const results = [];
  let baseline = "";
  // Repeat the baseline for each pair to catch an unstable operator check. Do not contend for shared ports.
  for (const { name, input, size } of rows) {
    if (!size.files) {
      results.push({ name, eligible: false, reasons: ["No changed files."], ...size });
      continue;
    }
    const replay = await runComparison(probe, raw, original.state, input.state, {
      recheck() { check(original); check(input); }, checkOnly: true,
    });
    const observed = JSON.stringify(replay.record.before);
    if (baseline && baseline !== observed) throw new Error("Baseline checks disagreed between candidates. No selection is reliable.");
    baseline = observed;
    results.push({ name, eligible: replay.passed, reasons: replay.reasons, ...size, checks: replay.record });
  }
  check(original);
  for (const row of rows) check(row.input);
  const passing = results.filter(r => r.eligible);
  const churn = (a: ReturnType<typeof measure>, b: ReturnType<typeof measure>) =>
    a.lines - b.lines || a.files - b.files || a.repositories - b.repositories;
  const best = passing.sort(churn)[0];
  const preferred = best ? passing.filter(r => !churn(r, best)).map(r => r.name) : [];
  // A ticket can be visible outside the repository. Use stable positions in
  // the report, never source labels, paths, repository names or check text.
  const reviewBrief = [
    !best ? "Which customer outcome needs a better reproduction or a different fix?" :
      preferred.length > 1 ? "Which additional check or team priority should decide the tie?" :
      "What risk or dependency could outweigh the smaller passing change?",
    ...results.map((r, i) => {
      const verdict = !r.files ? "no files changed, untested" : !r.eligible ? "ineligible" :
        !preferred.includes(r.name) ? "passed" : preferred.length > 1 ? "passed, tied" : "passed, least churn";
      return `C${i + 1} | ${verdict} | lines ${r.lines}, files ${r.files}, repositories ${r.repositories}`;
    }),
    "C numbers follow the report order. Local checks only. No approval granted.",
    "Comparison inputs " + digest,
    "Recorded results " + sha(JSON.stringify(results)),
  ].join("\n");
  return { schema: "autonomi.comparison/1", advisoryOnly: true, digest, reviewBrief, ...inputs, candidates: results.map((r, i) =>
    ({ ...r, commits: rows[i]!.input.commits })), preferred,
    decision: !best ? "no-eligible-candidate" : preferred.length > 1 ? "tied" : "lowest-churn-passing",
    ranking: ["changed lines", "changed files", "changed repositories"] };
}
