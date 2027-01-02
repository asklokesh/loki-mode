// Operator-supplied historical results can test a plan without running repository code.
// This comparison does not issue a VERIFIED verdict, an approval or a deployment receipt.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { duplicateKey } from "../util/knowledge.ts";
import { parseFactoryYaml } from "../factory.ts";

const MAX_BYTES = 1024 * 1024;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
type Heads = readonly (readonly (string | null)[])[];
type Fields = Record<string, unknown>;
type Result = {
  passed: boolean;
  reasons: string[];
  basis: "operator-supplied";
  evidenceSha256?: string;
  changed: string[];
  reproduced: string[];
  checkCount: number;
};
const empty = (): Result => ({ passed: false, basis: "operator-supplied", reasons: [], changed: [], reproduced: [], checkCount: 0 });
function exact(value: unknown, names: string[]): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n));
}
const revision = (s: unknown): s is string => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s) && !/^0+$/.test(s);
const source = (s: unknown): s is string => revision(s) && s.length === 64;

function compare(report: Result, raw: string, config: string, heads: Heads) {
  if (Buffer.byteLength(raw) > MAX_BYTES) return "Evidence is larger than 1 MiB.";
  report.evidenceSha256 = sha(raw);
  const doc: unknown = JSON.parse(raw);
  if (duplicateKey(raw) !== null) return "Duplicate JSON key in replay.";
  if (!exact(doc, ["schema", "configSha256", "before", "after"]) || doc.schema !== "autonomi.replay/1")
    return "Expected an autonomi.replay/1 report.";
  if (doc.configSha256 !== sha(config)) return "The replay belongs to a different factory.yaml revision.";
  const { profile, repositories } = parseFactoryYaml(config);
  const declared = profile.verification?.checks;
  if (!declared || !Object.values(declared).some(c => c.kind === "outcome"))
    return "Declare at least one protected outcome check in factory.yaml.";
  const current = new Map<string, string>();
  for (const row of heads) {
    const [repo, head] = row;
    if (row.length !== 2 || !repo || current.has(repo) || !revision(head))
      return "A replay requires unique local revisions from --root.";
    current.set(repo, head);
  }
  if (current.size !== repositories.length || repositories.some(r => !current.has(r)))
    return "Checkouts must match the entire application.";
  const { before, after } = doc;
  if (!exact(before, ["revisions", "checks"]) || !exact(after, ["revisions", "checks"]) ||
      !exact(before.revisions, repositories) || !exact(after.revisions, repositories))
    return "Include the full declared repository set on both sides.";
  for (const repo of repositories) {
    const prev = before.revisions[repo], next = after.revisions[repo];
    if (!revision(prev) || !revision(next) || prev.length !== next.length || next !== current.get(repo))
      return `Invalid or stale revision for ${repo}. Match the candidate to the current checkout.`;
    if (prev !== next) report.changed.push(repo);
  }
  if (report.changed.length === 0) return "The baseline and candidate are identical.";
  const checks = Object.keys(declared);
  const baseline = new Map<string, { sha256: string; failed: boolean }>();
  for (const [name, rows] of [["before", before.checks], ["after", after.checks]] as const) {
    if (!Array.isArray(rows) || rows.length !== checks.length)
      return `Include every declared check exactly once in ${name}.`;
    const seen = new Set<string>();
    for (const row of rows) {
      if (!exact(row, ["id", "sha256", "status"]) || typeof row.id !== "string" ||
          !Object.hasOwn(declared, row.id) || seen.has(row.id) || !source(row.sha256))
        return `Unknown, duplicate or malformed check in ${name}.`;
      seen.add(row.id);
      if (row.status !== "pass" && row.status !== "fail")
        return `Missing, skipped, errored or inconclusive ${name} check: ${row.id}.`;
      if (name === "before") {
        baseline.set(row.id, { sha256: row.sha256, failed: row.status === "fail" });
      } else {
        const original = baseline.get(row.id);
        if (original?.sha256 !== row.sha256) return `Check source changed for ${row.id}.`;
        if (row.status !== "pass") return `Candidate check failed: ${row.id}.`;
        if (declared[row.id]!.kind === "outcome" && original.failed) report.reproduced.push(row.id);
      }
    }
  }
  report.checkCount = checks.length;
  if (!report.reproduced.length) return "No outcome assertion failed on the baseline and passed on the candidate.";
  return null;
}

export function compareReplay(raw: string, config: string, revisions: Heads): Result {
  const result = empty();
  try {
    const reason = compare(result, raw, config, revisions);
    if (reason) result.reasons.push(reason);
    else result.passed = true;
  } catch { result.reasons.push("Cannot parse the replay or application profile."); }
  return result;
}

export function readStableEvidence(file: string): string {
  const prior = lstatSync(file);
  if (!prior.isFile() || prior.size > MAX_BYTES) throw new Error();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const data = Buffer.alloc(prior.size + 1);
    let size = 0;
    while (size < data.length) {
      const n = readSync(fd, data, size, data.length - size, null);
      if (!n) break;
      size += n;
    }
    if (size !== prior.size) throw new Error();
    for (const now of [fstatSync(fd), lstatSync(file)]) {
      if (!now.isFile() || now.dev !== prior.dev || now.ino !== prior.ino || now.size !== size ||
          now.mtimeMs !== prior.mtimeMs || now.ctimeMs !== prior.ctimeMs) throw new Error();
    }
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size));
    return raw;
  } finally { closeSync(fd); }
}

export function evaluateReplay(file: string, config: string, revisions: Heads): Result {
  try {
    return compareReplay(readStableEvidence(file), config, revisions);
  } catch {
    return { ...empty(), reasons: ["Expected one stable regular UTF-8 replay file up to 1 MiB."] };
  }
}

const ISOLATION_LIMIT = 8;
class ProbeFailure extends Error {}
export class IncompleteIsolation extends Error {
  constructor(message: string, readonly diagnostic: unknown) { super(message); }
}

// The local operator supplies the check program directly. Never select a
// program from the application profile or from either version under test.
export async function runComparison(
  script: string, config: string,
  before: { dirs: Record<string, string>; revisions: Heads },
  after: { dirs: Record<string, string>; revisions: Heads },
  options?: { recheck: () => void; seed?: string; checkOnly?: boolean },
) {
  const { dirname, isAbsolute, relative, resolve, sep } = await import("node:path");
  const { realpathSync } = await import("node:fs");
  const { run } = await import("../util/shell.ts");
  if (!isAbsolute(script) || realpathSync(script) !== resolve(script))
    throw new Error("Choose an absolute, non-linked operator check outside both sets of repositories.");
  const { profile, repositories } = parseFactoryYaml(config);
  if (!exact(before.dirs, repositories) || !exact(after.dirs, repositories))
    throw new Error("Incomplete checkout locations.");
  const dirs = [...Object.values(before.dirs), ...Object.values(after.dirs)].map(d => realpathSync(d));
  if (dirs.some(d => { const rel = relative(d, script); return rel !== ".." && !rel.startsWith(".." + sep); }))
    throw new Error("Keep the operator check outside all checkouts.");
  const content = readStableEvidence(script);
  if (Buffer.byteLength(content) > 60000 || content.includes("\0")) throw new Error("Expected a text check up to 60000 bytes.");
  const checks = profile.verification?.checks ?? {};
  const ids = Object.keys(checks);
  if (!ids.some(id => checks[id]!.kind === "outcome")) throw new Error("Declare a customer outcome to test.");
  const original = new Map(before.revisions.map(([repo, head]) => [repo, head]));
  const changed = after.revisions.filter(([repo, head]) => original.get(repo) !== head);
  if (!changed.length) throw new Error("The two checkout sets have identical revisions.");
  const isolate = options && !options.checkOnly;
  if (isolate && changed.length > ISOLATION_LIMIT)
    throw new Error(`Isolation supports at most ${ISOLATION_LIMIT} changed repositories. No probes started.`);
  const verifyInputs = () => {
    if (content !== readStableEvidence(script)) throw new Error("The operator check changed. Repeat the comparison.");
    options?.recheck();
  };
  const side = async ({ dirs, revisions }: typeof before) => {
    const locations = JSON.stringify(dirs);
    if (Buffer.byteLength(locations) > 60000) throw new Error("Checkout inventory too large for a local check.");
    const result = await run(["/usr/bin/env", "-i", "PATH=/usr/bin:/bin", "LOKI_WORKSPACE_DIRS=" + locations, "/bin/sh", "-c", content],
      { check: true, group: true, cwd: dirname(script) });
    verifyInputs();
    if (result.exitCode !== 0 || result.timedOut || result.hung || result.silent || result.stdout.length > 65536)
      throw new ProbeFailure("The operator check did not complete. No behavior inferred.");
    let values: unknown;
    try { values = JSON.parse(result.stdout); } catch { throw new ProbeFailure("Expected one JSON object from the operator check."); }
    if (!exact(values, ids) || duplicateKey(result.stdout) !== null) throw new ProbeFailure("Expected every declared check exactly once.");
    const outcomes = ids.map(id => {
      const status = values[id];
      if (status !== "pass" && status !== "fail") throw new ProbeFailure("A check did not report pass or fail.");
      return { id, status, sha256: sha(content) };
    });
    return { revisions: Object.fromEntries(revisions.map(row => [row[0]!, row[1]])), checks: outcomes };
  };
  // The same operator probe may share a port or database. Do not count a
  // collision between its two executions as a reproduced failure.
  if (options) verifyInputs();
  const first = await side(before);
  const last = await side(after);
  const record = { schema: "autonomi.replay/1", configSha256: sha(config), before: first, after: last };
  const replay = { ...compareReplay(JSON.stringify(record), config, after.revisions), basis: "local-operator-check", record };
  if (!isolate) return replay;

  // A result only describes this one substitution into the full candidate.
  // Different old checkouts must never accumulate across iterations.
  const results: (Awaited<ReturnType<typeof side>> & { repo: string; classification: string; reproduced: string[]; newFailures: string[] })[] = [];
  if (replay.passed && (!options.seed || replay.changed.includes(options.seed))) {
    const baselineFailures = new Set(first.checks.filter(c => c.status === "fail").map(c => c.id));
    for (const repo of replay.changed) {
      const mixed = await side({
        dirs: { ...after.dirs, [repo]: before.dirs[repo]! },
        revisions: after.revisions.map(row => row[0] === repo ? [repo, first.revisions[repo]!] : row),
      }).catch(error => {
        if (!(error instanceof ProbeFailure)) throw error;
        verifyInputs();
        const reason = `Incomplete comparison after restoring ${repo}. ${error.message}`;
        throw new IncompleteIsolation(reason, { ...replay, passed: false, reasons: [...replay.reasons, reason],
          isolation: { advisoryOnly: true, incomplete: true, failedRepo: repo, extraRuns: results.length + 1, results } });
      });
      const failed = mixed.checks.filter(c => c.status === "fail").map(c => c.id);
      const reproduced = failed.filter(id => baselineFailures.has(id));
      const newFailures = failed.filter(id => !baselineFailures.has(id));
      const classification = newFailures.length ? "unexpected-failure" : reproduced.length ? "required-by-check" : "review-removal";
      results.push({ repo, classification, ...mixed, reproduced, newFailures });
      if (newFailures.length) {
        replay.passed = false;
        replay.reasons.push(`Restoring ${repo} caused a new failure. Review mixed-version compatibility.`);
      }
    }
  }
  return { ...replay, isolation: { advisoryOnly: true, extraRuns: results.length, results } };
}
