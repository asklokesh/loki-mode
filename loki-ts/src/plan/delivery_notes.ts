// What goes with a delivery besides the code: the support note, the state of each flag step, the runbook commands and the steps the plan is missing. Read
// from the program record and the repository's files only. Nothing here runs a command, turns a flag on or writes anywhere.
import { asksAnyStep, contractOf, HOME_REPO, isFlagStep, missingSteps, stepAsks, type OrderStep } from "../knowledge/change_order.ts";
import { goalLines, lineProven } from "./ledger.ts";
import type { ProgramPart, ProgramRecord } from "./record.ts";

type StepPart = ProgramPart & { step?: OrderStep; flag?: string };
/** A file as the program branch of a repository has it, or null when it cannot be read. */
export type ReadFile = (repo: string, path: string) => string | null;

const one = (s: string): string => s.replace(/\s+/g, " ").trim();
const NOT_RUN = "(not run)";

/** The commands in a runbook's shell blocks. A command counts as run only when `ran` holds it exactly. */
export function runbookCommands(markdown: string, ran: ReadonlySet<string> = new Set()): { command: string; run: boolean }[] {
  const out: { command: string; run: boolean }[] = [];
  let fence = "", shell = false, pending = "";
  for (const raw of markdown.split("\n")) {
    const line = raw.trim(), mark = /^(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (mark && (!fence || (line.startsWith(fence) && !mark[2]))) {
      if (fence) { fence = ""; pending = ""; }
      else { fence = mark[1]!; shell = /^(|sh|bash|shell|zsh|console|powershell)$/i.test(mark[2]!); }
      continue;
    }
    if (!fence || !shell || !line || line.startsWith("#")) continue;
    pending += line.replace(/^\$\s+/, "").replace(NOT_RUN, "").trim();
    if (pending.endsWith("\\")) { pending = pending.slice(0, -1); continue; }
    out.push({ command: pending, run: ran.has(pending) });
    pending = "";
  }
  return out;
}

/** The support note: only goal lines a check showed on the final tree, and apart from them the lines a person agreed to leave out. */
export function supportNote(rec: Pick<ProgramRecord, "acceptance">): string[] {
  const lines = goalLines(rec), shown = lines.filter(lineProven);
  const left = lines.filter((l) => l.state === "dropped" && !!l.accepted);
  const other = lines.length - shown.length - left.length;
  return [
    "### Support note",
    "Shown by a check (proven goal lines). Merging and releasing are separate; nothing here says a customer has it yet.",
    ...(shown.length ? shown.map((l) => `- ${one(l.text)}`) : ["- none"]),
    ...(left.length ? ["Left out, agreed by a person (accepted drop); not delivered:", ...left.map((l) => `- ${one(l.text)} (agreed by ${l.accepted!.by})`)] : []),
    ...(other > 0 ? [`${other} goal line${other === 1 ? " is" : "s are"} not shown yet and not part of this note.`] : []),
  ];
}

/** The delivery sections for a pull request or plan. Empty for a goal that calls for no step beyond the code and has none. */
export function deliveryNotes(rec: Pick<ProgramRecord, "goal" | "acceptance" | "waves">, read: ReadFile): string[] {
  const parts = rec.waves.flatMap((w) => Object.values(w.parts) as StepPart[]).filter((p) => !p.closing && !p.withdrawn && !p.superseded_by);
  const asks = stepAsks(rec.goal), stepped = parts.filter((p) => p.step);
  if (!asksAnyStep(asks) && stepped.length === 0) return [];
  const flags = stepped.filter((p) => isFlagStep(p.step)).map((p) => {
    const where = p.state === "done" ? "built on the program branch" : p.state === "held" ? `not built: ${one(p.note ?? "held")}` : "not built";
    return `- ${p.flag ?? "(flag not named)"}: ${p.step === "flag_add" ? "add, switched off" : p.step === "flag_enable" ? "turn on" : "remove"}, ${where} (part ${p.id})`;
  });
  const runbook = parts.filter((p) => p.step === "operations").flatMap((p) => {
    const repo = contractOf(p.repo ?? HOME_REPO) ?? p.repo ?? HOME_REPO;
    if (p.state !== "done") return [`- part ${p.id} has not landed; there is no runbook to read`];
    const files = (p.touched ?? []).filter((f) => /\.(md|markdown|rst|txt)$/i.test(f));
    if (files.length === 0) return [`- part ${p.id} changed no text file; no runbook command is known`];
    return files.flatMap((f) => {
      const text = read(repo, f);
      if (text === null) return [`- ${f}: could not be read; its commands are unknown`];
      // No record says a runbook command ran, so none is marked as run.
      return runbookCommands(text).map((c) => `- ${f}: \`${c.command.replace(/`/g, "'")}\` ${NOT_RUN}`);
    });
  });
  const missing = missingSteps(asks, parts);
  return [
    ...(flags.length ? ["### Flag steps", "Loki turns no flag on in a running system.", ...flags, ""] : []),
    ...(runbook.length ? ["### Runbook commands", ...runbook, ""] : []),
    ...(missing.length ? ["### Missing steps", ...missing.map((m) => `- ${m}`), ""] : []),
    ...supportNote(rec), "",
  ];
}
