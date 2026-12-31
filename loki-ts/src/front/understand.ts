// What a person at a terminal means by the words after `loki`. Pure: the caller passes the facts of the folder and carries the answer out. No model is asked.
// The rule throughout: a control word (stop, undo, release, check) counts only when the whole sentence is about Loki's own work. "Stop the timer when it is
// paused" is work on an app, so a sentence that only begins like a command is never taken for one. What fits nothing gets one question, never a guess.
import { commandShapedGoal, findCommand, suggestCommand } from "../cli/registry.ts";

export interface Facts {
  slug: string | null; // owner/repo of this checkout's origin
  host: string; // the server that name is on
  paused: boolean; // the newest live run holds at a pause
  blocked: { run: string; choices: number } | null; // the newest run that waits for an answer
  pathKind: (p: string) => "file" | "dir" | null;
  receipt: (p: string) => boolean; // the file is a signed document of Loki
}
/** One thing to do: a command line as a person would type it, one sentence that says it, and why it was read so. `inside`: done in this process, nothing is started. */
export interface Step { argv: string[]; say: string; why: string; inside?: "now" | "undo" }
export type Reading =
  | { kind: "typed" } // an existing command, or a word that means nothing: goes on exactly as typed
  | { kind: "do"; step: Step }
  | { kind: "pick"; question: string; picks: { key: string; step: Step }[] } // any other reply does nothing
  | { kind: "words"; question: string; then: (reply: string) => Reading };

const TYPED: Reading = { kind: "typed" };
const act = (argv: string[], say: string, why: string, inside?: Step["inside"]): Reading => ({ kind: "do", step: { argv, say, why, ...(inside ? { inside } : {}) } });

/** The word after a command name that only a sentence has there: `loki stop the run`. bin/loki `_loki_front_door` holds the same list. */
const SENTENCE_WORD = new Set("the a an my this that it all everything last what how why is are now me please".split(" "));
/** Commands that take free text of their own, or that pass over words after them today: never read as a sentence. */
const FREE_TEXT = new Set(["start", "run", "quick", "ask", "chat", "edit", "plan", "grill", "spec", "estimate", "wiki", "memory", "magic", "steer", "agent", "quickstart", "help", "cancel", "pause"]);

const IT = "(?:it|this|that|everything|loki|(?:(?:the|my|this|that) )?(?:(?:last|latest|current|running) )?(?:run|build|change|changes|work)|the last one|what (?:it|you|loki) did)";
const CHANGE = "(?:it|this|everything|what i (?:did|changed|have)|(?:(?:the|my|this) )?(?:current )?(?:change|changes|work|branch|code|diff))";
const whole = (s: string): RegExp => new RegExp(`^(?:${s})$`, "i");
const NEEDS = whole("what (?:needs me|do you need(?: from me)?|now|next|should i do(?: now| next)?)");
const STATE = whole(`status|state|progress|(?:what is|what's|show(?: me)?|what are) (?:the |my )?(?:status|state|progress)(?: of ${IT})?|(?:what is|what's) (?:going on|happening|running)|status of ${IT}|what (?:are you doing|is loki doing|did (?:you|loki|it) (?:do|change))|(?:how is|how's) ${IT} (?:going|doing)|is ${IT} (?:done|finished|ready|still running|running)|are you done(?: yet)?|why did (?:you|${IT}) (?:fail|stop)|what changed`);
const STOP = whole(`(?:stop|halt|abort|cancel)(?: ${IT})?(?: now)?`), STOP_ALL = whole("(?:stop|halt|abort|cancel) (?:all|all runs|every run|all the runs|everything everywhere)");
const GO_ON = whole(`(?:continue|resume|carry on|go on|keep going)(?: with)?(?: ${IT})?`);
const UNDO = whole(`(?:undo|revert|roll back|rollback|take back)(?: ${IT})?`);
const CHECK = whole(`(?:check|verify|review|test|prove) ${CHANGE}|check|is ${CHANGE} (?:ok|okay|safe|good|correct|right|ready|ready to merge|safe to merge)|does (?:it|this) work`);
const RECEIPT = whole("(?:check|verify) (?:the )?(?:last |latest )?(?:run|receipt|result)");
const PULL = whole("(?:check|verify|review|test)(?: out)?(?: the)?(?: (?:pr|pull request))? ?(?:#?(\\d+)|([\\w.-]+/[\\w.-]+)#(\\d+)|(https://\\S+/pull/\\d+)\\S*)");
const MERGE = whole("merge(?: the)?(?: (?:pr|pull request))? ?#?(\\d+)");
const CLOSE = whole("close(?: the)?(?: issue)? ?(?:#?(\\d+)|([\\w.-]+/[\\w.-]+#\\d+)|(https://\\S+/issues/\\d+))(?: (?:as|because it is|it is|it's) (?:done|fixed|finished|complete|completed))?");
const MERGE_WHICH = whole("merge(?: all)?(?: (?:it|this|that|them|everything|(?:(?:the|my|this) )?(?:prs?|pull requests?)))?");
const RELEASE = whole("(?:deploy|release|ship|publish|launch)(?: (?:it|this|that|(?:the|my|this) (?:app|site|website|change|changes|project|product)))?(?: (?:to|on|in) (?:the )?(?:preview|staging|production|prod|live|web|internet))?|go live|put (?:it|this) (?:live|online)");
const SETUP = whole("(?:check|fix) (?:my |the |loki's )?(?:setup|set up|install|installation)|is (?:loki|everything) (?:set up|installed|working)(?: right| correctly)?");
const HUB = whole("(?:open |show(?: me)? )?(?:the )?(?:hub|dashboard)");
const HELP = whole("what can (?:you|loki|i) do|how do i use (?:you|loki|this)|help me|help please");
const LABELLED = whole('(?:fix|do|run|build|work on)(?: all)?(?: the)?(?: open)? issues (?:label(?:l)?ed|with(?: the)? label|tagged) "?([\\w:.-]+)"?');
const ANSWER = /^(?:my answer is|the answer is|answer:|answer with)\s+(.+)$/is;

const POLITE = /^(?:(?:hey|hi|ok|okay|loki|please|now|just|let's|let us|go and|can you|could you|would you|will you|i want (?:you |loki )?to|i need (?:you |loki )?to|i'd like (?:you |loki )?to|help me(?= \w+ ))[\s,:]+)+/i;
const WORK = /^(?:add|adjust|allow|apply|automate|build|bump|change|clean|combine|configure|connect|convert|correct|create|delete|design|develop|disable|document|drop|enable|ensure|extend|extract|finish|fix|generate|handle|hide|implement|improve|increase|integrate|introduce|make|merge|migrate|modernize|move|optimi[sz]e|pin|port|prevent|reduce|redesign|refactor|remove|rename|reorgani[sz]e|replace|resolve|restructure|rewrite|set up|simplify|solve|sort|speed up|split|support|swap|translate|turn|update|upgrade|validate|work on|write)\s+\S/i;
const QUESTION = /^(?:what|what's|why|how|how's|where|when|who|which|is|are|does|did|has|have|should|do (?:we|you|i|they)|can|could|explain|describe|tell me|show me (?:how|where|why|what))\b/i;
const SPEC_FILE = /\.(?:md|markdown|txt|pdf|docx)$/i; // a .json or .yaml file can be a setting as well as a request, so it gets the question

/** Said at the end after a comma or a full stop, these are options, not part of the goal. "Run the cleanup in the background" keeps its last words. */
const SAID: readonly { re: RegExp; flags: (m: RegExpExecArray) => string[]; say: string }[] = [
  { re: /[,.;]\s*(?:and )?(?:without a|with no|no) (?:pr|pull request)$/i, flags: () => ["--no-pr"], say: "no pull request" },
  { re: /[,.;]\s*(?:and )?(?:do it |run it )?in the background$/i, flags: () => ["--detach"], say: "in the background" },
  { re: /[,.;]\s*(?:and )?spend(?:ing)? (?:at most|no more than|up to|max(?:imum)?) (?:\$|usd ?)(\d+(?:\.\d+)?)$/i, flags: (m) => ["--max-cost", m[1]!], say: "with your spend limit" },
  { re: /[,.;]\s*(?:and )?(?:just show(?: me)? (?:the plan|what you would do)|do not start(?: it)?(?: yet)?|dry run)$/i, flags: () => ["--dry-run"], say: "as a preview, nothing is started" },
];

/** A start of `goal`, with the options said in words taken out of it. */
function work(goal: string, tail: readonly string[], why: string): Step {
  let text = goal.trim();
  const flags: string[] = [], said: string[] = [];
  for (let found = true; found;) {
    found = false;
    for (const o of SAID) {
      const m = o.re.exec(text);
      if (!m) continue;
      flags.push(...o.flags(m)); said.push(o.say); text = text.slice(0, m.index).trim(); found = true;
    }
  }
  const shown = text.length > 90 ? `${text.slice(0, 87).trimEnd()}...` : text;
  return { argv: ["start", text, ...flags, ...tail], say: `Starting work: ${shown.replace(/\s+/g, " ")}${said.length ? ` (${said.join(", ")})` : ""}`, why };
}
const question = (text: string): Step => ({ argv: ["ask", text], say: "Looking for the answer in this project's documents (no model is asked, nothing changes)", why: "it reads as a question" });

/** What a sentence means. `typedAs`: the words as they were given, for the start of a goal that is passed on whole. */
export function sentence(raw: string, tail: readonly string[], f: Facts): Reading {
  const text = raw.trim(), polite = text.replace(POLITE, "").replace(/[\s,]+please[.!]?$/i, "").trim(), s = polite.replace(/[\s.!?]+$/, "").replace(/\s+/g, " ");
  if (tail.length === 0) { // an option belongs to work: a sentence with one is never a control sentence
    if (NEEDS.test(s)) return act([], "What needs you now", "you asked what is next", "now");
    if (STATE.test(s)) return act(["status"], "The state of the newest run here", "you asked how the work stands");
    if (STOP_ALL.test(s)) return { kind: "pick", question: "Stop the run in this folder (f), or every run on this computer (a)?", picks: [
      { key: "f", step: { argv: ["stop"], say: "Stopping the run in this folder", why: "you chose this folder" } }, { key: "a", step: { argv: ["stop", "--all"], say: "Stopping every run on this computer", why: "you chose every run" } }] };
    if (STOP.test(s)) return act(["stop"], "Stopping the run in this folder; other folders go on", "you asked to stop");
    if (GO_ON.test(s)) return f.paused ? act(["resume"], "The paused run goes on", "the newest run here is paused") : act(["start"], "Going on with what was interrupted here", "no run is paused, and loki start offers the interrupted one");
    if (UNDO.test(s)) return act([], "The plan to undo the newest finished run; nothing is changed yet", "you asked to undo, and applying it is a step of its own", "undo");
    if (RECEIPT.test(s)) return act(["verify"], "Checking the newest run's receipt", "you named the run, not the change in this folder");
    // --out holds the default: with an option `loki verify` reads the change in this folder, without one the newest run's receipt
    if (CHECK.test(s)) return act(["verify", "--out", ".loki/verify"], "Checking the change in this folder; nothing is changed", "you asked for a check of your own work, so the newest receipt is not what is read");
    if (SETUP.test(s)) return /^fix/i.test(s) ? act(["doctor", "--fix"], "Checking the setup and fixing what is safe to fix", "you asked to fix the setup") : act(["doctor"], "Checking the setup", "you asked about the setup");
    if (RELEASE.test(s)) return act(["deploy"], "How this would be released. Nothing is released now: that takes loki deploy --execute", "a release is never started from a sentence");
    if (HUB.test(s)) return act(["dashboard"], "Opening the Hub", "you named it");
    if (HELP.test(s)) return act(["help"], "What Loki does", "you asked for help");
    const said = ANSWER.exec(polite);
    if (said && f.blocked) return act(answerArgs(said[1]!.trim(), f), `Answering the question run ${f.blocked.run} waits on; the run goes on`, "a run waits for an answer");
    const pull = PULL.exec(s);
    if (pull) {
      const repo = pull[2] ?? f.slug, n = pull[1] ?? pull[3], url = pull[4] ?? (repo && n ? `https://${f.host}/${repo}/pull/${n}` : null);
      if (url) return act(["verify", url], `Checking pull request ${url} in a container; nothing is pushed`, pull[1] ? `the number is a pull request of ${repo}, this folder's origin` : "you named the pull request");
      return { kind: "words", question: "Which repository is that pull request in (owner/name)?", then: (r) => (/^[\w.-]+\/[\w.-]+$/.test(r) ? act(["verify", `https://${f.host}/${r}/pull/${n}`], `Checking pull request ${n} of ${r} in a container; nothing is pushed`, "you named the repository") : TYPED) };
    }
    const merge = MERGE.exec(s);
    if (merge) return { kind: "pick", question: `Merge pull request ${merge[1]} through Loki's checks? (y/N)`, picks: [{ key: "y", step: { argv: ["merge", "pr", merge[1]!], say: `Merging pull request ${merge[1]} when its checks allow it`, why: "you said yes" } }] };
    const close = CLOSE.exec(s); // it shows the comment it would write and asks there, so nothing is asked twice
    if (close) return act(["issues", "close", close[1] ? `#${close[1]}` : (close[2] ?? close[3])!], `Closing issue ${close[1] ? `#${close[1]}` : (close[2] ?? close[3])!}; you see what Loki writes on it first`, "you asked to close it");
    if (MERGE_WHICH.test(s)) return { kind: "words", question: "Which pull request should Loki merge (its number)?", then: (r) => (/^#?\d+$/.test(r) ? sentence(`merge ${r.replace("#", "")}`, [], f) : TYPED) };
    const label = LABELLED.exec(s)?.[1];
    if (label && f.slug) return { kind: "pick", question: `Start one paid run for every open issue of ${f.slug} labelled ${label}? (y/N)`, picks: [{ key: "y", step: { argv: ["start", f.slug, "--label", label], say: `Starting a run for every open issue labelled ${label}`, why: `you said yes; the repository is this folder's origin` } }] };
  }
  const starts = WORK.test(polite), asks = !starts && (QUESTION.test(polite) || /\?$/.test(text));
  if (asks) {
    if (text.split(/[.;?!]\s+/).slice(1).some((p) => WORK.test(p.replace(POLITE, "")))) return unclear(text, tail); // "Why is it slow? Fix it."
    return tail.length ? unclear(text, tail) : { kind: "do", step: question(text) };
  }
  if (starts || text.includes("\n") || text.split(/\s+/).length > 12 || /(?:^|\s)(?:[\w.-]+\/[\w.-]+)?#\d+\b|\/issues\/\d+/.test(text)) return { kind: "do", step: work(text, tail, starts ? "it asks for something to be done" : "it reads as a description of work") };
  return tail.length ? { kind: "do", step: work(text, tail, "an option of a start was given with it") } : unclear(text, tail);
}
function unclear(text: string, tail: readonly string[]): Reading {
  return { kind: "pick", question: "Should Loki do this as work (w), or answer it as a question (q)?", picks: [
    { key: "w", step: work(text, tail, "you chose work") }, { key: "q", step: { ...question(text), why: "you chose a question" } }] };
}
/** The options of `loki answer`: a number is one of the offered choices, anything else is the answer itself. */
function answerArgs(said: string, f: Facts): string[] {
  const n = Number(said), choice = /^\d+$/.test(said) && f.blocked !== null && n >= 1 && n <= f.blocked.choices;
  return ["answer", ...(f.blocked ? [f.blocked.run] : []), ...(choice ? ["--choice", said] : ["--text", said])];
}

/** Commands whose name is an everyday verb: a sentence that begins with one and is not clear gets the question. After any other command's name the words go on as typed. */
const EVERYDAY = new Set(["stop", "undo", "deploy", "verify", "review", "merge", "share", "preview"]);

export function understand(args: readonly string[], f: Facts): Reading {
  const dash = args.findIndex((a) => a.startsWith("-")), words = dash < 0 ? [...args] : args.slice(0, dash), tail = dash < 0 ? [] : args.slice(dash);
  const first = words[0];
  if (first === undefined) return args.length ? TYPED : act([], "What needs you now", "nothing was typed after loki", "now");
  if (words.length === 1 && /\s/.test(first.trim())) { // one quoted sentence
    const r = sentence(first, tail, f), started = r.kind !== "do" || ["start", "ask"].includes(r.step.argv[0] ?? "");
    if (started && commandShapedGoal(first) !== null) return TYPED; // "status --help": refused with that command's help, as before
    // work without an option said in words goes on as typed, so the command that runs is the one it always was
    return r.kind === "do" && r.step.argv[0] === "start" && r.step.argv[1] === first.trim() && r.step.argv.length === 2 + tail.length ? { kind: "do", step: { ...r.step, argv: [...args] } } : r;
  }
  if (words.length > 1 && (/\s/.test(first) || /#\d+$|^https?:\/\/|^(?:jira|linear):/i.test(first))) return TYPED; // several issues, or words of two kinds: as before
  const cmd = findCommand(first), removed = cmd?.cls === "REMOVED";
  if (first === "answer" && words.length > 1 && tail.length === 0 && !/^e10-/.test(words[1]!) && f.blocked)
    return act(answerArgs(words.slice(1).join(" "), f), `Answering the question run ${f.blocked.run} waits on; the run goes on`, "it is the newest run here that waits for an answer");
  if (args.length === 1 && first === "undo") return sentence(first, tail, f); // it needed a run id and --plan
  if (cmd && !removed) {
    if (words.length < 2 || FREE_TEXT.has(cmd.name) || !SENTENCE_WORD.has(words[1]!.toLowerCase()) || cmd.subcommands?.some((c) => c.name === words[1]) || f.pathKind(words[1]!)) return TYPED;
    const text = words.join(" "), r = sentence(text, tail, f);
    if (r.kind !== "do" || r.step.argv[0] !== "ask" && (r.step.argv[0] !== "start" || GO_ON.test(text))) return r.kind !== "pick" || EVERYDAY.has(cmd.name) ? r : TYPED;
    return EVERYDAY.has(cmd.name) ? unclear(text, tail) : TYPED;
  }
  if (words.length > 1) {
    if (first === "route" || !onlyOptions(tail)) return TYPED;
    const text = words.join(" "), r = sentence(text, tail, f);
    // a removed command or a mistyped one never starts work by itself: it goes on as typed, to the line that says so
    const starts = r.kind === "do" && r.step.argv[0] === "start";
    return starts && (removed || (!WORK.test(text.replace(POLITE, "")) && suggestCommand(first) !== undefined)) ? TYPED : r;
  }
  if (removed) return TYPED;
  return oneWord(first, tail, f);
}

/** Whether what follows an unquoted sentence is options of a start and their values. "fix the --json output" is not: it needs quotes, and the line that says so is printed. */
function onlyOptions(tail: readonly string[]): boolean {
  const alone = new Set(["--no-pr", "--dry-run", "--detach", "-d", "--bg", "--verbose", "-v", "--quiet", "--fresh", "--no-follow", "--program", "--base-current"]);
  const valued = new Set(["--max-cost", "--budget", "--max-time", "--provider", "--model", "--session-model", "--host", "--isolation"]);
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i]!, name = a.split("=")[0]!;
    if (alone.has(a) || (valued.has(name) && a.length > name.length + 1)) continue;
    if (!valued.has(a) || tail[++i] === undefined || tail[i]!.startsWith("-")) return false;
  }
  return true;
}

/** One word that is no command: a file, a folder, a link, a ticket, a repository, a word said plainly, or a slip of the finger. */
function oneWord(w: string, tail: readonly string[], f: Facts): Reading {
  const kind = f.pathKind(w), about = (what: string): Reading => ({ kind: "words", question: `What should be done with ${what}?`, then: (r) => (r ? { kind: "do", step: work(`${r} (${w})`, tail, "you said what to do with it") } : TYPED) });
  if (/^https?:\/\//i.test(w)) return /\/(?:pull|issues|browse)\/|linear\.app\/.+\/issue\//i.test(w) ? TYPED : about("this page");
  if (/#\d+$|^(?:jira|linear):/.test(w)) return TYPED; // an issue: bin/loki starts it as it always did
  if (kind === "dir") return act([], `What needs you in ${w}`, "it is a folder", "now");
  if (kind === "file") {
    if (f.receipt(w)) return act(["verify", w, ...tail], "Checking this receipt", "the file is a signed document of Loki");
    return SPEC_FILE.test(w) ? act(["start", w, ...tail], `Starting work from ${w}`, "it is a written request") : about(w);
  }
  if (/^[1-9]\d*$/.test(w) || /^[A-Z][A-Z0-9_]*-\d+$/.test(w)) return act(["start", w, ...tail], `Starting work on ${/^\d/.test(w) ? `issue ${w} of ${f.slug ?? "this repository"}` : `ticket ${w}`}`, "it is the number of an issue");
  if (/^[\w.-]+\/[\w.-]+$/.test(w) && !w.startsWith(".") && !/\.\w{1,8}$/.test(w)) return { kind: "words", question: `Which issue of ${w} should Loki work on (its number)?`, then: (r) => (/^#?\d+$/.test(r) ? act(["start", `${w}#${r.replace("#", "")}`, ...tail], `Starting work on issue ${r} of ${w}`, "you named the issue") : TYPED) };
  const plain = sentence(w, tail, f);
  if (plain.kind === "do" && plain.step.argv[0] !== "ask" && plain.step.argv[0] !== "start") return plain;
  if (GO_ON.test(w)) return plain;
  const near = suggestCommand(w);
  return near ? { kind: "pick", question: `There is no command ${w}. Do you mean loki ${near}? (y/N)`, picks: [{ key: "y", step: { argv: [near, ...tail], say: `Running loki ${near}`, why: "you said yes" } }] } : TYPED;
}
