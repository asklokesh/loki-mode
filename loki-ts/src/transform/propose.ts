// transform/propose.ts: the session that chooses test inputs. It gets a folder holding only a copy of the slice's old code, so it can neither
// change the system nor see new code; it writes inputs, never expected results.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSessionRunner } from "../engine10/session.ts";
import { hangSilenceS, type SessionRunner } from "../engine10/types.ts";
import { providerCause, rerunOnQuota, sessionKind } from "../runner/retry_class.ts";
import { chooseSessionModel } from "../util/claude_model.ts";
import { type Ask, type Propose, readInputs } from "./capture.ts";
import type { Slice } from "./slices.ts";

const ANSWER = "proposals.jsonl";

function brief(slice: Slice, ask: Ask): string {
  const shape = slice.kind === "call"
    ? [
        `One line per input: {"entry": "${slice.entries[0]}", "args": [10.5, "abc"], "kwargs": {}}`,
        'Values are plain JSON. For a type JSON lacks write {"t": "tuple", "v": [1, 2]}, {"t": "set", "v": [..]}, {"t": "bytes", "v": "<base64>"}, {"t": "decimal", "v": "1.10"}, {"t": "date", "v": "2024-01-31"} or {"t": "datetime", "v": "2024-01-31T10:00:00"}.',
        ...(slice.program ? [`${slice.program} is also run as a program. Write at least 5 inputs for that too: {"args": ["--total", "in.txt"], "stdin": "", "files": {"in.txt": "first line\\n"}}, with no "entry". It starts in an empty folder that holds only the files you list.`] : []),
      ]
    : ['One line per input: {"args": ["--total", "in.txt"], "stdin": "", "files": {"in.txt": "first line\\n"}}. The program starts in an empty folder that holds only the files you list.'];
  return [
    `You choose test inputs for old code that will be replaced. Loki runs the old code on each input and records what it does; the new code must do the same.`,
    `The code is in this folder: ${slice.files.join(", ")}. Read it. Do not change it, do not write code, and do not say what the result should be.`,
    `Write your inputs to ${ANSWER} in this folder.`,
    ...shape,
    "Cover ordinary use, the edges (empty, zero, negative, very large, repeated, unsorted, odd characters) and the inputs that make the code raise or refuse.",
    "Write at least 15 inputs.",
    "Leave out anything that depends on the clock, chance, the network or this machine: such an input cannot be a test.",
    ...(ask.functions_without.length ? [`These have no test yet: ${ask.functions_without.join(", ")}.`] : []),
    ...(ask.program_runs_missing ? [`There are too few runs of ${slice.program} as a program.`] : []),
    ...(ask.branches_missed.length ? [`These branches (file:line:outcome) are not reached yet: ${ask.branches_missed.slice(0, 200).join(", ")}.`] : []),
    ...(ask.dropped.length ? ["These inputs were not usable:", ...ask.dropped.map((d) => `  ${d.input}: ${d.why}`)] : []),
  ].join("\n");
}

/** The session ended without an answer. `everyone`: the next slice's session would end the same way (no sign-in, no credit, a usage limit). */
export class SessionFailed extends Error {
  constructor(message: string, readonly everyone: boolean) { super(message); }
}

/** `tree` holds the old system. `spent` gets each session's dollars, null when they were not measured. */
export function sessionPropose(o: { repoDir: string; id: string; tree: string; slice: Slice; provider: string; remaining: () => number | null; spent: (usd: number | null) => void; sessions?: SessionRunner }): Propose {
  return async (ask) => {
    const cwd = mkdtempSync(join(tmpdir(), "loki-inputs-"));
    let usd: number | null = null;
    try {
      for (const f of o.slice.files) {
        mkdirSync(dirname(join(cwd, f)), { recursive: true });
        copyFileSync(join(o.tree, f), join(cwd, f));
      }
      const emit = (type: string, _stage: string | null, data: Record<string, unknown>): void => {
        if (type === "cost" && typeof data["usd"] === "number") usd = (usd ?? 0) + data["usd"];
      };
      const runner = o.sessions ?? createSessionRunner({ provider: o.provider, lokiRoot: join(o.repoDir, ".loki"), emit, remaining: o.remaining });
      const signal = new AbortController().signal;
      const answer = join(cwd, ANSWER);
      const pin = o.provider === "claude" ? chooseSessionModel().pin : null; // the model a run would start with
      const call = (): ReturnType<SessionRunner["run"]> => runner.run({
        stage: "plan", brief: brief(o.slice, ask), tier: "development", iterationId: `${o.id}-${o.slice.id}-inputs-${ask.round}`, limitS: Infinity, signal, cwd, outputs: [answer], ...(pin ? { model: pin } : {}),
      });
      const r = await rerunOnQuota(call, sessionKind, { now: () => Date.now() }, signal, Date.now() + hangSilenceS() * 1000);
      if (r.exit !== 0 && !existsSync(answer)) {
        const kind = sessionKind(r) ?? "unknown";
        throw new SessionFailed(`the session that chooses the inputs failed: ${providerCause(r.stderrTail, o.provider) ?? kind}`, ["auth", "quota_exhausted", "usage_limit"].includes(kind));
      }
      return existsSync(answer) ? readInputs(o.slice, readFileSync(answer, "utf8")) : [];
    } finally {
      o.spent(usd);
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}
