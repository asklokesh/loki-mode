import "./home-guard.ts";
// Guard rows of the one recorded reading of a task (util/intent_card.ts TaskReading) and its readers: open choices and the stray function hold.
// A file of its own: no existing fixture owns the reading. Pure imports, no model.
// Usage: bun reading.ts <repo root>
import { readFileSync } from "node:fs";

const [ROOT] = process.argv.slice(2) as [string];
const src = `${ROOT}/loki-ts/src`;
const card = await import(`${src}/util/intent_card.ts`);
const spec = await import(`${src}/features/spec_ambiguity.ts`);
const facts = await import(`${src}/util/proof_facts.ts`);
const { ISSUE_CONTEXT_HEAD } = await import(`${src}/engine10/fetch_issue.ts`);
const say = (name: string, ok: unknown, got?: unknown): void => console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : `: ${JSON.stringify(got)?.slice(0, 600)}`}`);

const task = "Fix all rounding in `alpha`. Apply the SAME fix   everywhere it occurs. No changelog entry please.";
const good = { every_place: { value: true, quote: "the same fix everywhere it occurs" } };
const kept = card.readingOf({ ...good, changelog: { value: "not_wanted", quote: "not in the task at all" }, lint: { value: true, quote: "all" } }, task);
say("R1 a quoted point is kept, a missing or short quote is dropped", kept?.every_place?.value === true && !kept.changelog && !kept.lint, kept);
say("R2 garbage is no reading and the output round-trips", [null, 1, "x", [], {}, { choices: [{}] }].every((v) => card.readingOf(v, task) === undefined) && JSON.stringify(card.readingOf(kept, task)) === JSON.stringify(kept), kept);

const file = { path: "src/m.js", base: "function alpha(x) {\n  return x + 1;\n}\nfunction beta(y) {\n  return y * 3;\n}\n", head: "function alpha(x) {\n  return x + 2;\n}\nfunction beta(y) {\n  return y * 4;\n}\n" };
const stray = (reading?: unknown): string[] => facts.strayFunctions(facts.changeNames(["alpha", "beta"], [file], task, card.readingOf(reading, task)), file);
const held = (v: string[]): boolean => JSON.stringify(v) === '["beta"]';
say("R3 no reading: held", held(stray()), stray());
say("R4 quote not in the task: held", held(stray({ every_place: { value: true, quote: "change every single place" } })));
say("R5 quote in the task, every place meant: lifted", JSON.stringify(stray(good)) === "[]", stray(good));
say("R6 value false with a good quote: held", held(stray({ every_place: { value: false, quote: good.every_place.quote } })));

const issue = "Either cache the result or recompute it each time.";
const full = `${issue}\n\n${ISSUE_CONTEXT_HEAD}\nMaintainer: you should recompute it each time.`;
const choice = { sentence: issue, options: ["cache the result", "recompute it each time"], preferred: 0, fallback: false, quote: "cache the result or recompute" };
const reading = card.readingOf({ choices: [choice] }, full);
say("R7a no reading: no choice", spec.detectOpenChoices(issue).length === 0);
say("R7b a reading gives the choice", spec.detectOpenChoices(issue, reading)[0]?.options.length === 2, reading);
const comments = [{ author: "m", association: "OWNER", body: "you should recompute it each time." }];
const late = card.readingOf({ choices: [{ ...choice, quote: "Maintainer: you should" }] }, full);
say("R7c a quote found only in the comments is dropped", late === undefined && spec.resolveChoices(full, { reading: late, comments }).length === 0, late);
say("R7d a comment never says that every place is meant", card.readingOf({ every_place: { value: true, quote: "you should recompute it each time" } }, full) === undefined);
const plain = spec.resolveChoices(issue, { reading })[0], ruled = spec.resolveChoices(full, { reading, comments })[0];
say("R8 a preference settles it and a maintainer comment outranks it", plain?.basis === "task_preferred" && ruled?.basis === "maintainer" && ruled.picked === 1, [plain, ruled]);

const answer = { size: "small", title: "t", acceptance: [{ line: "l", source: "stated", from: "" }], assumptions: [], contradictions: [], questions: [], reading: good };
say("R9a no task, no reading", card.understandOf(answer).reading === undefined && card.understandOf(answer, task).reading !== undefined);
const intake: Record<string, unknown> = { task };
card.joinUnderstood(intake, { understand: card.understandOf(answer, task) });
say("R9b the reading is joined and a forged one is rejected", card.runReading(intake)?.every_place?.value === true && card.runReading({ task, task_reading: { every_place: { value: true, quote: "rewrite the whole project" } } }) === undefined, intake);

const lines = card.readingLines(card.readingOf({ ...good, choices: [{ sentence: "s", options: ["one way", "two way"], preferred: null, fallback: false, quote: "No changelog entry" }] }, task));
say("R10 exact sentences and the no-reading line once", JSON.stringify(lines) === JSON.stringify(['Every place is meant, not only the one named ("the same fix everywhere it occurs").', "The issue offers 2 ways and prefers none."]) && JSON.stringify(card.readingLines(undefined)) === JSON.stringify([card.READING_NONE]), lines);

const text = ["features/spec_ambiguity.ts", "util/proof_facts.ts"].map((p) => readFileSync(`${src}/${p}`, "utf8")).join("\n");
say("R11 the word lists are gone", !/ASKS_ALL|LIST_HEAD|PREF_NAMED|eitherOr/.test(text));
