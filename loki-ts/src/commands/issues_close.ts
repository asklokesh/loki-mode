// `loki issues close <issue>`: a person closes an issue whose work is merged. Loki writes one comment with what was asked, what its own run showed for each line and what
// a person was still asked to read, names the pull request (GitHub then links the two), gives the issue the labels of the pull request, and closes it. Nothing is changed
// before a yes. A file of its own: no other command closes an issue, and issues_run.ts starts work, it does not end it.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghHost } from "../util/code_host.ts";
import { maskOutbound } from "../util/redact.ts";
import { recordDir, repoRuns } from "../util/repo_record.ts";
import { labelOf, quoteSafe } from "../engine10/hold_labels.ts";
import { OLD_LABELS, PR_LABELS } from "../engine10/stages/pr.ts";
import { claimSh, ghOf, runIssue, type ClaimSh, type GhResult } from "./issues_run.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { defaultConfirm } from "./undo_apply.ts";

const USAGE = "usage: loki issues close <owner/repo#N | #N | run id> [--pr <n>] [--dry-run] [--json] [--yes]\n";
const MARK = "<!-- loki-closed -->";
const SLUG = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export interface CloseDeps { cwd: string; env: NodeJS.ProcessEnv; gh: (args: readonly string[]) => GhResult; sh: ClaimSh; confirm: (q: string) => Promise<boolean>; out: (s: string) => void; err: (s: string) => void }
interface Pr { number: number; title: string; url: string; state: string; mergedAt: string | null; mergedBy: string | null; branch: string; labels: string[]; files: number; plus: number; minus: number; body: string }
export interface ClosePlan { slug: string; number: number; title: string; url: string; state: string; pr: Pr; also: number[]; open: number[]; add: string[]; drop: string[]; body: string }

const obj = (s: string): Record<string, unknown> | null => { try { const v = JSON.parse(s) as unknown; return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; } };
const file = (p: string): Record<string, unknown> | null => { try { return obj(readFileSync(p, "utf8")); } catch { return null; } };
const names = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap((l) => (typeof (l as { name?: unknown })?.name === "string" ? [(l as { name: string }).name] : [])) : []);
const ownLabels: readonly string[] = [...Object.values(PR_LABELS).map((l) => l.name), ...OLD_LABELS];

/** The runs of a repository on this machine: this folder's, and those of the clone Loki keeps for it. */
function runsOf(slug: string, cwd: string, env: NodeJS.ProcessEnv): { id: string; dir: string }[] {
  const at = new Map<string, string>();
  for (const base of [cwd, (() => { try { return recordDir(`${ghHost() ?? "github.com"}/${slug}`.toLowerCase(), env); } catch { return null; } })()]) {
    if (!base) continue;
    for (const r of base === cwd ? repoRuns(cwd, undefined, env) : repoRuns(base, base, env)) if (!at.has(r.id)) at.set(r.id, r.dir);
  }
  return [...at].map(([id, dir]) => ({ id, dir }));
}

/** What Loki's own record of a run says, in lines a person can check. Only what the record holds: a line with no result reads "not checked". Pure reads. */
function recordLines(dir: string): string[] {
  const r = file(join(dir, "receipt.json")), x = file(join(dir, "result.json")); if (!r) return [];
  const rows = Array.isArray(r["issue_acceptance"]) ? (r["issue_acceptance"] as { line?: unknown; status?: unknown }[]).filter((a) => typeof a?.line === "string") : [];
  const word = (s: unknown): string => (s === "met" ? "checks passed" : s === "not_checked" || s === undefined ? "not checked" : "not shown");
  const checks = Array.isArray(r["checks"]) ? (r["checks"] as { name?: unknown; result?: unknown; n?: unknown }[]).filter((c) => typeof c?.name === "string") : [];
  const passed = checks.filter((c) => c.result === "pass"), other = checks.filter((c) => c.result !== "pass");
  const list = (xs: typeof checks, say: (c: (typeof checks)[number]) => string): string[] => [...xs.slice(0, 12).map((c) => `- ${say(c)}`), ...(xs.length > 12 ? [`- and ${xs.length - 12} more`] : [])];
  const left = Array.isArray(x?.["left"]) ? (x!["left"] as { what?: unknown }[]).flatMap((i) => (typeof i?.what === "string" ? [i.what] : [])) : [];
  return [
    ...(rows.length ? ["**What was asked, and what Loki's own run showed**", ...rows.map((a) => `- ${word(a.status)}: ${quoteSafe(String(a.line))}`), ""] : []),
    ...(passed.length ? ["**Tests that passed in that run**", ...list(passed, (c) => `${quoteSafe(String(c.name))}${typeof c.n === "number" ? ` (${c.n} test${c.n === 1 ? "" : "s"})` : ""}`), ""] : []),
    ...(other.length ? ["**Checks that did not pass or did not run**", ...list(other, (c) => `${quoteSafe(String(c.name))}: ${quoteSafe(String(c.result ?? "no result"))}`), ""] : []),
    ...(left.length ? ["**What a person was asked to read before the merge**", ...left.slice(0, 8).map((w) => `- ${quoteSafe(w)}`), ...(left.length > 8 ? [`- and ${left.length - 8} more`] : []), ""] : []),
  ];
}

export function writeUp(p: Omit<ClosePlan, "body">, runs: readonly { id: string; dir: string }[], by: string): string {
  const built = p.pr.branch.startsWith("loki/") ? p.pr.branch.slice(5) : null, run = built ? runs.find((r) => r.id === built) : undefined, said = run ? recordLines(run.dir) : [];
  const label = run ? file(join(run.dir, "result.json"))?.["label"] : null;
  // a later run that read the work as there already and ended on it
  const again = runs.filter((r) => r.id !== built && r.id > (built ?? "")).filter((r) => { const i = runIssue(r.dir); return i?.repo.toLowerCase() === p.slug.toLowerCase() && i.number === p.number && file(join(r.dir, "result.json"))?.["label"] === "ALREADY_SATISFIED"; }).pop();
  return maskOutbound([MARK, `**Done in #${p.pr.number}**: ${quoteSafe(p.pr.title)}`, "",
    `${p.pr.url} was merged${p.pr.mergedAt ? ` on ${p.pr.mergedAt.slice(0, 10)}` : ""}${p.pr.mergedBy ? ` by ${p.pr.mergedBy}` : ""}. It changed ${p.pr.files} file${p.pr.files === 1 ? "" : "s"} (+${p.pr.plus} -${p.pr.minus}).${p.also.length ? ` Also merged for this issue: ${p.also.map((n) => `#${n}`).join(", ")}.` : ""}`, "",
    ...(said.length ? said : [built ? "The record of the Loki run that built it is not on the machine this was closed from, so the pull request is where its checks are." : "This pull request was not built by Loki, so there is no Loki record of its checks.", ""]),
    ...(typeof label === "string" ? [`Loki's label for that run: ${labelOf(label).words}.`] : []),
    ...(again ? [`A later run (${again.id}) read the code again and found the work there already.`] : []),
    `Closed by ${by} with Loki${run ? ` (built by run ${run.id})` : ""}. Checks that pass can still miss something; reopen this issue if it does not do what was asked.`].join("\n"));
}

/** Everything the close would do, read from GitHub and this machine's records; or why it cannot. Changes nothing. */
export function planClose(ref: { slug: string; number: number }, prAsked: number | null, d: Pick<CloseDeps, "gh" | "cwd" | "env">): ClosePlan | { error: string } {
  const at = `${ref.slug}#${ref.number}`, is = d.gh(["issue", "view", String(ref.number), "--repo", ref.slug, "--json", "number,title,state,labels,url"]), i = is.rc === 0 ? obj(is.stdout) : null;
  if (!i || typeof i["state"] !== "string") return { error: `${at} could not be read from GitHub. Check the number, and that gh auth status shows you signed in` };
  if (/\/pull\/\d+$/.test(String(i["url"]))) return { error: `${at} is a pull request, not an issue` };
  const seen = d.gh(["api", `repos/${ref.slug}/issues/${ref.number}/timeline`, "--paginate", "--jq", '.[] | select(.event == "cross-referenced" and .source.issue.pull_request != null) | [.source.issue.repository.full_name, .source.issue.number, (.source.issue.pull_request.merged_at // ""), .source.issue.state] | @tsv']);
  if (seen.rc !== 0 && prAsked === null) return { error: `the pull requests of ${at} could not be read from GitHub; name one with --pr <n>` };
  const rows = (seen.rc === 0 ? seen.stdout : "").split("\n").map((l) => l.split("\t")).filter((c) => c.length === 4 && c[0]!.toLowerCase() === ref.slug.toLowerCase());
  const nums = (f: (c: string[]) => boolean): number[] => [...new Set(rows.filter(f).map((c) => Number(c[1])))].sort((a, b) => b - a), merged = nums((c) => c[2] !== "");
  const view = (n: number): Pr | null => {
    const r = d.gh(["pr", "view", String(n), "--repo", ref.slug, "--json", "number,title,url,state,mergedAt,mergedBy,headRefName,isCrossRepository,labels,changedFiles,additions,deletions,body"]), v = r.rc === 0 ? obj(r.stdout) : null;
    return v ? { number: n, title: String(v["title"] ?? ""), url: String(v["url"] ?? ""), state: String(v["state"] ?? ""), mergedAt: typeof v["mergedAt"] === "string" ? v["mergedAt"] : null, mergedBy: typeof (v["mergedBy"] as { login?: unknown } | null)?.login === "string" ? (v["mergedBy"] as { login: string }).login : null, branch: v["isCrossRepository"] === true ? "" : String(v["headRefName"] ?? ""), labels: names(v["labels"]), files: Number(v["changedFiles"]) || 0, plus: Number(v["additions"]) || 0, minus: Number(v["deletions"]) || 0, body: String(v["body"] ?? "") } : null;
  };
  const did = new RegExp(`\\b(?:clos(?:e|es|ed)|fix(?:es|ed)?|resolv(?:e|es|ed)|refs?)\\b:?\\s+(?:(?:${ref.slug.replace(/[.]/g, "\\.")})?#|https?://\\S+/${ref.slug.replace(/[.]/g, "\\.")}/issues/)${ref.number}\\b`, "i");
  let pr: Pr | null, also: number[] = [];
  if (prAsked !== null) { pr = view(prAsked); if (!pr) return { error: `pull request #${prAsked} of ${ref.slug} could not be read from GitHub` }; }
  else {
    const mine = merged.map(view).filter((p): p is Pr => p !== null && (did.test(p.body) || (p.branch.startsWith("loki/") && p.title.includes(`(#${ref.number})`))));
    mine.sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt))); pr = mine[0] ?? null; also = mine.slice(1).map((p) => p.number);
    if (!pr) return { error: `no merged pull request says it is for ${at}, so there is nothing to close it with.${merged.length ? ` Merged ones that only mention it: ${merged.slice(0, 5).map((n) => `#${n}`).join(", ")}.` : ""} If one of them did the work, name it with --pr <n>` };
  }
  if (pr.state !== "MERGED") return { error: `pull request #${pr.number} is ${pr.state.toLowerCase()}, not merged, so ${at} stays open` };
  const have = names(i["labels"]), add = pr.labels.filter((l) => !have.includes(l)), drop = have.filter((l) => ownLabels.includes(l) && !pr!.labels.includes(l));
  const p = { slug: ref.slug, number: ref.number, title: String(i["title"] ?? ""), url: String(i["url"] ?? ""), state: i["state"].toUpperCase(), pr, also, open: nums((c) => c[2] === "" && c[3] === "open").filter((n) => n !== pr!.number), add, drop };
  const who = d.gh(["api", "user", "--jq", ".login"]);
  return { ...p, body: writeUp(p, runsOf(ref.slug, d.cwd, d.env), who.rc === 0 && /^[\w-]+$/.test(who.stdout.trim()) ? who.stdout.trim() : "a person") };
}

function refOf(said: string, cwd: string, env: NodeJS.ProcessEnv): { slug: string; number: number } | string {
  const url = /^https?:\/\/[^/]+\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/.exec(said), full = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(said), bare = /^#?(\d+)$/.exec(said);
  if (url || full) { const m = (url ?? full)!; return { slug: m[1]!, number: Number(m[2]) }; }
  if (bare) { const slug = /github[^/:]*[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(readOriginUrl(cwd) ?? "")?.[1]; return slug ? { slug, number: Number(bare[1]) } : `this folder has no GitHub origin, so name the repository too: loki issues close owner/repo#${bare[1]}`; }
  const run = repoRuns(cwd, undefined, env).find((r) => r.id === said), i = run && existsSync(run.dir) ? runIssue(run.dir) : null;
  return i ? { slug: i.repo, number: i.number } : `"${said.slice(0, 80)}" is not an issue (owner/repo#N) or a run of one in this folder`;
}

export async function runIssuesClose(args: readonly string[], inject: Partial<CloseDeps> = {}): Promise<number> {
  const cwd = inject.cwd ?? process.cwd(), env = inject.env ?? process.env, out = inject.out ?? ((s: string) => void process.stdout.write(s)), err = inject.err ?? ((s: string) => void process.stderr.write(s));
  let said: string | null = null, pr: number | null = null, yes = false, dry = false, json = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!, eq = /^--pr=(.*)$/.exec(a);
    if (a === "--yes") yes = true; else if (a === "--dry-run") dry = true; else if (a === "--json") json = true;
    else if (a === "--pr" || eq) { const v = (eq ? eq[1]! : args[++k] ?? "").replace(/^#/, ""); if (!/^[1-9]\d{0,8}$/.test(v)) { err(USAGE); return 2; } pr = Number(v); }
    else if (a.startsWith("-") || said !== null) { err(USAGE); return 2; } else said = a;
  }
  if (said === null) { err(USAGE); return 2; }
  const fail = (why: string, rc = 1): number => { if (json) out(`${JSON.stringify({ ok: false, error: why })}\n`); else err(`loki: ${why}.\n`); return rc; };
  const ref = refOf(said, cwd, env); if (typeof ref === "string") return fail(ref, 2);
  if (!SLUG.test(ref.slug) || ref.number < 1) return fail("that is not an issue on GitHub", 2);
  const gh = inject.gh ?? ghOf(cwd, env), p = planClose(ref, pr, { gh, cwd, env });
  if ("error" in p) return fail(p.error);
  const at = `${p.slug}#${p.number}`, view = { issue: at, title: p.title, url: p.url, pr: { number: p.pr.number, title: p.pr.title, url: p.pr.url, merged_at: p.pr.mergedAt }, open: p.open, labels: p.pr.labels, add: p.add, drop: p.drop, body: p.body };
  if (p.state === "CLOSED") { if (json) out(`${JSON.stringify({ ok: true, closed: true, already: true, ...view })}\n`); else out(`${at} is closed already. Nothing was changed.\n`); return 0; }
  if (json && !yes) { out(`${JSON.stringify({ ok: true, closed: false, ...view })}\n`); return 0; }
  if (!json) out([`Close ${at}: ${p.title}`, `  Pull request  #${p.pr.number}, merged${p.pr.mergedAt ? ` ${p.pr.mergedAt.slice(0, 10)}` : ""}`, `  Labels        ${p.pr.labels.join(", ") || "the pull request has none"}${p.drop.length ? ` (takes away ${p.drop.join(", ")})` : ""}`, ...(p.open.length ? [`  Still open    ${p.open.map((n) => `#${n}`).join(", ")} also name${p.open.length === 1 ? "s" : ""} this issue; closing leaves ${p.open.length === 1 ? "it" : "them"} open`] : []), "", "The comment Loki writes on the issue:", "", ...p.body.split("\n").slice(1).map((l) => (l ? `  ${l}` : "")), "", ""].join("\n"));
  if (dry) { out("Nothing was changed.\n"); return 0; }
  if (!yes && !(await (inject.confirm ?? defaultConfirm)("Write this on the issue, set the labels and close it?"))) { out(`Nothing was changed. To close it without being asked: loki issues close ${at} --pr ${p.pr.number} --yes\n`); return 2; }
  const arg = (l: string): string => (l.includes(",") ? `"${l}"` : l), tmp = mkdtempSync(join(tmpdir(), "loki-close-")), body = join(tmp, "comment.md"); // gh reads a label list as comma separated
  try {
    writeFileSync(body, `${p.body}\n`);
    const own = readOriginUrl(cwd), origin = own && own.toLowerCase().replace(/\.git\/?$/, "").endsWith(p.slug.toLowerCase()) ? own : `https://${ghHost() ?? "github.com"}/${p.slug}.git`;
    const r = (inject.sh ?? claimSh(cwd, origin, { env, timeoutMs: 180_000 }))(["issue-close", ...p.add.flatMap((l) => ["--add", arg(l)]), ...p.drop.flatMap((l) => ["--drop", arg(l)]), String(p.number), body]);
    if (r.status !== 0 || !/^closed$/m.test(r.stdout)) return fail(`${at} was not closed: ${r.stdout.match(/^skipped: (.*)$/m)?.[1] ?? (r.stderr.split("\n").map((l) => l.trim()).filter(Boolean).pop()?.replace(/^engine10-push: /, "").slice(0, 300) || `exit ${r.status}`)}`);
    const unset = /^labels not set$/m.test(r.stdout);
    if (json) out(`${JSON.stringify({ ok: true, closed: true, labels_set: !unset, ...view })}\n`);
    else out(`Closed ${at} as done in #${p.pr.number}. ${unset ? "Its labels could not be set; everything else is done." : p.pr.labels.length ? `Labels: ${p.pr.labels.join(", ")}.` : ""}\n${p.url}\n`);
    return 0;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
