// `loki review eval` on a taken back change (13.52.0): propose, confirm and the score. No stub and no model: a throwaway git repository and its note.
// New file: the command's other rows (tests/min/engine10-e2e-stub.sh) start a stub command line; these need none.
// Legs (a leg turns red only on its own plant):
//   E1 a squash commit, its revert and a "tb-" note give one unconfirmed case: base, head, the reverted lines
//   E2 a second propose writes nothing
//   E3 a rolled back note with no revert gives no case and the sentence
//   E4 scores.json counts a confirmed case and not an unconfirmed one
//   E5 confirm as an agent is refused and the file is unchanged; a person's confirm sets the sentence
// Usage: HOME=<throwaway> bun review-eval.ts <repo root> <temp dir>
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [ROOT, TMP] = process.argv.slice(2) as [string, string];
const HOME = join(TMP, "home"), REPO = join(TMP, "repo");
mkdirSync(HOME, { recursive: true });
mkdirSync(REPO, { recursive: true });
process.env.HOME = HOME;
delete process.env.LOKI_AGENT_ROLE;
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);
const ev = await import(`${ROOT}/loki-ts/src/commands/review_eval.ts`);
const pl = await import(`${ROOT}/loki-ts/src/util/pr_lessons.ts`);
const git = (...a: string[]): string => execFileSync("git", ["-C", REPO, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8" }).trim();
const commit = (text: string, msg: string): string => { writeFileSync(join(REPO, "calc.ts"), text); git("add", "calc.ts"); git("commit", "-q", "-m", msg); return git("rev-parse", "HEAD"); };

git("init", "-q");
const base = commit("a\nb\nc\n", "start");
const landed = commit("a\nB\nc\n", "Change b (#41)");
git("revert", "--no-edit", landed);
commit("a\nb\nc\nd\n", "Change d (#42)");
for (const [n, how] of [[41, "reverted"], [42, "rolled back"]] as const) pl.proposeFromTakenBack(REPO, { run_id: "r1", pr: `o/r#${n}`, pr_url: `https://github.com/o/r/pull/${n}`, how, title: "Change", files: ["calc.ts"] });

let out = "", err = "";
const cli = async (args: string[], env: NodeJS.ProcessEnv = {}): Promise<number> => { out = ""; err = ""; return ev.runReviewEval(args, { out: (s: string) => { out += s; }, err: (s: string) => { err += s; }, cwd: REPO, env }); };
await cli(["propose", "--json"]);
const first = JSON.parse(out);
const id: string = first.proposed[0];
const file = join(ev.evalHome(REPO), "cases", `${id}.json`);
const c = JSON.parse(readFileSync(file, "utf8"));
say("E1 one unconfirmed case from the revert", first.proposed.length === 1 && c.base === base && c.head === landed && c.confirmed === false && c.method === "taken-back" && JSON.stringify(c.fix.files) === JSON.stringify([{ path: "calc.ts", lines: [[2, 2]] }]), [first, c]);
say("E3 a rolled back note with no revert gives the sentence", first.skipped.length === 1 && first.skipped[0] === "No case for #42: it was rolled back with no revert commit, so there are no lines to blame.", first.skipped);
await cli(["propose", "--json"]);
say("E2 a second propose writes nothing", JSON.parse(out).proposed.length === 0, out);

const recs = [{ case: id, kind: "bug", arm: "A", run: 1, ok: true, findings: [{ text: "x", severity: "important", files: ["calc.ts"], lines: [2] }], usd: null, seconds: 1, model: "m" }];
const res = join(ev.evalHome(REPO), "results", "r1");
mkdirSync(res, { recursive: true });
writeFileSync(join(res, "cases.json"), JSON.stringify([c]));
writeFileSync(join(res, "reviews.jsonl"), `${JSON.stringify(recs[0])}\n`);
const scores = (): { cases: number; rows: { found: number; of: number; model: string }[] } => JSON.parse(readFileSync(join(ev.evalHome(REPO), "scores.json"), "utf8"));
await cli(["report"]);
const before = scores();
const unchanged = readFileSync(file, "utf8");
const refused = await cli(["confirm", id], { LOKI_AGENT_ROLE: (await import(`${ROOT}/loki-ts/src/util/agent_identity.ts`)).AGENT_ROLES[0] });
say("E5 confirm as an agent is refused and the file is unchanged", refused === 1 && err === "Only a person can confirm a case.\n" && readFileSync(file, "utf8") === unchanged, [refused, err]);
await cli(["confirm", id, "--bug", "b was upper case"]);
await cli(["report"]);
const after = scores();
say("E4 the score counts a confirmed case only", before.cases === 0 && before.rows.length === 0 && after.cases === 1 && after.rows[0]?.found === 1 && after.rows[0]?.of === 1 && after.rows[0]?.model === "m" && JSON.parse(readFileSync(file, "utf8")).bug === "b was upper case", [before, after]);
