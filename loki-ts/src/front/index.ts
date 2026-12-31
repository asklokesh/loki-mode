// The front door: `loki` and any words after it, at a terminal. bin/loki asks here before it routes a command, and gets back the command line to run. This
// program starts nothing itself, so what spends, publishes, merges, deploys or deletes runs through the same command, with the same questions, as if typed.
// Not reached without a terminal on both ends, in CI, or inside a build session: a script gets exactly what it always got. New folder: cli.ts dispatches
// commands and registry.ts lists them; nothing owned reading a sentence.
import { existsSync, statSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { choices, hostFor, originOf } from "./options.ts";
import { understand, type Facts, type Reading, type Step } from "./understand.ts";

const say = (s: string): void => { process.stderr.write(`${s}\n`); };
/** The reply bin/loki reads on descriptor 3: a word (`on` is `run` with a server first), then one line per argument (a backslash and a line break written as \\ and \n), then a full stop. */
function reply(word: "typed" | "run" | "on" | "done", rest: readonly string[] = []): number {
  writeSync(3, `${[word, ...rest.map((a) => a.replaceAll("\\", "\\\\").replaceAll("\n", "\\n")), "."].join("\n")}\n`);
  return 0;
}
async function ask(q: string): Promise<string> {
  const rl = (await import("node:readline")).createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) => {
    rl.on("SIGINT", () => { rl.close(); process.exit(130); });
    rl.on("close", () => done(""));
    rl.question(`${q} `, (a) => { done(a.trim()); rl.close(); });
  });
}

/** A reply may be the letter or its word. */
const WHOLE: Readonly<Record<string, string>> = { y: "yes", w: "work", q: "question", f: "folder", a: "all" };

/** Whether a sentence can need the runs: how it begins, or a word for going on or answering anywhere in it ("would you resume"). */
export const asksRuns = (args: readonly string[]): boolean => /^(?:answer|my|the|continue|resume|carry|go|keep|please|ok|okay|loki|can|could)\b/i.test(args[0] ?? "") || /\b(?:answer|continue|resume|carry\s+on|go\s+on|keep\s+going)\b/i.test(args.join(" "));

/** At most five things. Everything else is one word away. */
export const firstHelp = (version: string): string => `Loki Mode v${version}

  loki                      What needs you now, and the next step
  loki <what you want>      Do work, answer a question, check, stop, release or undo
  loki <link or file>       Work on an issue, a ticket or a written request
  loki stop                 Stop the run in this folder
  loki doctor --fix         Get this computer ready

loki --why <what you want> says what Loki would do and why, and starts nothing.
Everything else: loki help all
`;

export async function front(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const why = argv[0] === "--why", args = why ? argv.slice(1) : argv; // only as the first word: other commands have a --why of their own
  if (!why && args.length === 1 && ["help", "--help", "-h"].includes(args[0]!)) {
    process.stdout.write(firstHelp((await import("../version.ts")).getVersion()));
    return reply("done", ["0"]);
  }
  const cwd = process.cwd(), origin = originOf(cwd, env);
  const kindOf = (p: string): "file" | "dir" | null => { try { const s = statSync(p); return s.isDirectory() ? "dir" : s.isFile() ? "file" : null; } catch { return null; } };
  // the runs are read only for a sentence that can need them
  const now = asksRuns(args) ? await (await import("./now.ts")).nowIn(cwd, env).catch(() => null) : null;
  const { isReceiptForm } = await import("../verify/command.ts");
  const facts: Facts = { slug: origin.slug, host: origin.host, paused: now?.paused ?? false, blocked: now?.blocked ?? null, pathKind: kindOf, receipt: (p) => isReceiptForm([p]) };

  let r: Reading = why && args.length === 0 ? { kind: "typed" } : understand(args, facts);
  if (why) { explain(r, args, cwd, origin, env); return reply("done", ["0"]); }
  if (r.kind === "words") {
    const a = await ask(r.question), then = a ? r.then(a) : null;
    if (then === null || then.kind === "typed") { say("Nothing was started."); return reply("done", ["2"]); }
    r = then;
  }
  if (r.kind === "pick") {
    const a = (await ask(r.question)).toLowerCase(), hit = r.picks.find((p) => a !== "" && (a === p.key || a === WHOLE[p.key]));
    if (!hit) { say("Nothing was started."); return reply("done", ["2"]); }
    r = { kind: "do", step: hit.step };
  }
  if (r.kind !== "do") {
    const host = hostFor(args, origin, env);
    if (host === null) return reply("typed");
    say(`loki: on ${host}, the server of this checkout (loki --why says more)`);
    return reply("on", [host, ...args]);
  }
  return carryOut(r.step, args, origin, env);
}

/** "Undo that": prints the plan `loki undo <run> --plan` prints, for the newest finished run of this repository. Applying it stays where it is. */
async function undoTarget(cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const { repoRuns } = await import("../util/repo_record.ts"), run = repoRuns(cwd, undefined, env).findLast((r) => existsSync(join(r.dir, "receipt.json")));
  if (!run) { process.stderr.write("loki: no finished run here to undo\n"); return 1; }
  return (await import("../commands/undo.ts")).runUndo([run.id, "--plan"], { runsRoot: dirname(run.dir), repoDir: cwd, env });
}
async function carryOut(step: Step, args: readonly string[], origin: ReturnType<typeof originOf>, env: NodeJS.ProcessEnv): Promise<number> {
  if (step.inside === "now") {
    const named = args.length === 1 && args[0] && !/\s/.test(args[0]) ? args[0] : null, dir = named ? resolve(named) : process.cwd();
    let isDir = false; try { isDir = named !== null && statSync(dir).isDirectory(); } catch { /* a word, not a folder */ }
    process.stdout.write(await (await import("./now.ts")).nowScreen(isDir ? dir : process.cwd(), isDir ? named : null, env));
    return reply("done", ["0"]);
  }
  say(`loki: ${step.say}`);
  if (step.inside === "undo") return reply("done", [String(await undoTarget(process.cwd(), env))]);
  const host = hostFor(step.argv, origin, env);
  return host ? reply("on", [host, ...step.argv]) : reply("run", step.argv);
}

const shown = (a: string): string => (/^[\w./:=#@,-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
/** `--why`: how the words were read, the command that would run and the options worked out for it. Nothing is started and nothing is asked. */
function explain(r: Reading, args: readonly string[], cwd: string, origin: ReturnType<typeof originOf>, env: NodeJS.ProcessEnv): void {
  const line = (s: Step): string => `${s.say}\n  because ${s.why}\n${s.argv.length ? `  the command: loki ${s.argv.map(shown).join(" ")}\n` : ""}`;
  const out = r.kind === "do" ? line(r.step) : r.kind === "pick" ? `Loki would ask: ${r.question}\n${r.picks.map((p) => `${p.key}: ${line(p.step)}`).join("")}` : r.kind === "words" ? `Loki would ask: ${r.question}\n` : args.length ? `Runs as typed: loki ${args.map(shown).join(" ")}\n` : "";
  const rows = choices(cwd, origin, env), wide = Math.max(...rows.map((x) => x.name.length));
  process.stdout.write(`${out}${out ? "\n" : ""}What a start here works out by itself:\n${rows.map((x) => `  ${x.name.padEnd(wide)}  ${x.value}\n  ${" ".repeat(wide)}  because: ${x.why}\n`).join("")}\nNothing was started.\n`);
}
