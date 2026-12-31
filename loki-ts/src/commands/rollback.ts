// v7.5.2: `loki rollback` CLI command.
//
// Wires the checkpoint rollback API at loki-ts/src/runner/checkpoint.ts which
// shipped in Phase 4 of Part A but had no user-visible entry point. Pre-v7.5.2
// the entire rollback surface (readCheckpoint, listCheckpoints,
// rollbackToCheckpoint, executeRollback) was tested but unreachable from a
// real `loki <command>` invocation -- bug-hunt H4 (dead code) finding F4.
//
// Subcommands:
//   loki rollback list                    -- list checkpoints
//   loki rollback show <id>               -- print metadata for one checkpoint
//   loki rollback to <id>                 -- restore to that checkpoint
//   loki rollback latest                  -- restore to the most recent checkpoint
//   loki rollback deploy                  -- print the provider rollback command for the last deploy

import {
  listCheckpoints,
  readCheckpoint,
  rollbackToCheckpoint,
  executeRollbackWithSnapshot,
} from "../runner/checkpoint.ts";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BOLD, CYAN, GREEN, NC, RED, YELLOW } from "../util/colors.ts";
import { ROLLBACK_BY_PROGRAM } from "../ship/adapters/index.ts";
import { suggestWord } from "../cli/registry.ts";
import { lokiDir } from "../util/paths.ts";

const ROLLBACK_SUBCOMMANDS = ["list", "show", "to", "latest", "deploy", "help"] as const;

const HELP = `Usage: loki rollback <subcommand>

Subcommands:
  list [--json]          List checkpoints (newest first); --json prints a JSON array
  show <id>              Print metadata for one checkpoint
  to <id>                Restore .loki/ state + context to that checkpoint
  latest                 Restore to the most recent checkpoint
  deploy [--json]        Print the provider rollback command for the last deploy
                         record (read-only; never runs it); --json prints one object

Restored automatically (safe, non-code):
  .loki/state/orchestrator.json
  .loki/queue/{pending,completed,in-progress,current-task}.json
  .loki/CONTINUITY.md            (iteration / conversation handoff context)

Re-undoable: every rollback first captures a forced pre-rollback snapshot of
your current state, so you can always undo the undo (the snapshot id is printed).

Source code is NOT touched by this command. To also restore the working tree
to the checkpoint's snapshot (if one was anchored at checkpoint time):
  git stash apply refs/loki/cp/<id>

Re-run \`loki start\` to resume from the restored state.
`;

export async function runRollback(argv: readonly string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    process.stdout.write(HELP);
    return sub === undefined ? 1 : 0;
  }

  // Reject unknown flags so a mistyped safety flag never runs the real rollback.
  const allowed = sub === "to" || sub === "latest" ? ["--force"] : sub === "list" || sub === "deploy" ? ["--json"] : [];
  if (["list", "show", "to", "latest", "deploy"].includes(sub)) {
    const bad = rest.find((a) => a.startsWith("-") && !allowed.includes(a));
    if (bad !== undefined) {
      process.stderr.write(`${RED}Unknown flag for rollback ${sub}:${NC} ${bad}\n`);
      process.stderr.write(HELP);
      return 2;
    }
  }

  switch (sub) {
    case "list": {
      // listCheckpoints returns oldest-first; reverse so users see newest at
      // the top (matches the "latest" subcommand semantics below).
      const items = [...listCheckpoints()].reverse();
      if (rest.includes("--json")) {
        process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        return 0;
      }
      if (items.length === 0) {
        process.stdout.write(`${YELLOW}No checkpoints found.${NC}\n`);
        return 0;
      }
      process.stdout.write(`${BOLD}Checkpoints${NC} (${items.length}, newest first):\n`);
      for (const m of items) {
        process.stdout.write(
          `  ${CYAN}${m.id}${NC}  iter=${m.iteration}  ${m.git_branch || "(no branch)"}@${(m.git_sha || "").slice(0, 7)}  ${m.timestamp}\n`,
        );
      }
      return 0;
    }

    case "show": {
      const id = rest[0];
      if (!id) {
        process.stderr.write(`${RED}Missing checkpoint id.${NC} Use \`loki rollback list\`.\n`);
        return 2;
      }
      try {
        const m = readCheckpoint(id);
        process.stdout.write(`${JSON.stringify(m, null, 2)}\n`);
        return 0;
      } catch (err) {
        process.stderr.write(`${RED}Failed to read checkpoint:${NC} ${(err as Error).message}\n`);
        return 1;
      }
    }

    case "to": {
      const id = rest[0];
      if (!id) {
        process.stderr.write(`${RED}Missing checkpoint id.${NC} Use \`loki rollback list\`.\n`);
        return 2;
      }
      return await executePlan(id, rest.includes("--force"));
    }

    case "latest": {
      // listCheckpoints returns oldest-first, so the latest is the last entry.
      const items = listCheckpoints();
      const latest = items[items.length - 1];
      if (!latest) {
        process.stderr.write(`${RED}No checkpoints found to roll back to.${NC}\n`);
        return 1;
      }
      process.stdout.write(`Rolling back to latest checkpoint: ${CYAN}${latest.id}${NC}\n`);
      return await executePlan(latest.id, rest.includes("--force"));
    }

    case "deploy":
      return await printDeployRollback(rest.includes("--json"));

    default:
      process.stderr.write(`Unknown subcommand: ${sub}\n`);
      {
        const hint = suggestWord(sub, ROLLBACK_SUBCOMMANDS);
        if (hint) process.stderr.write(`Did you mean '${hint}'?\n`);
      }
      process.stderr.write(HELP);
      return 2;
  }
}

async function executePlan(id: string, force = false): Promise<number> {
  let plan;
  try {
    plan = rollbackToCheckpoint(id);
  } catch (err) {
    process.stderr.write(`${RED}Cannot plan rollback:${NC} ${(err as Error).message}\n`);
    return 1;
  }
  if (plan.restore.length === 0) {
    process.stdout.write(
      `${YELLOW}Checkpoint ${id} has no restorable state files; nothing to do.${NC}\n`,
    );
    return 0;
  }
  // R6: force a pre-rollback snapshot first, so this restore is itself undoable.
  // If that snapshot fails, executeRollbackWithSnapshot aborts (no destructive
  // restore without a safety net) unless --force is passed.
  let result;
  try {
    result = await executeRollbackWithSnapshot(plan, undefined, force);
  } catch (err) {
    process.stderr.write(`${RED}Rollback aborted:${NC} ${(err as Error).message}\n`);
    return 1;
  }
  if (result.errors.length > 0) {
    for (const e of result.errors) {
      process.stderr.write(`${RED}restore error:${NC} ${e}\n`);
    }
    process.stderr.write(
      `${RED}Partial rollback: ${result.restored}/${plan.restore.length} files restored.${NC}\n`,
    );
    return 1;
  }
  process.stdout.write(
    `${GREEN}Rolled back ${result.restored}/${plan.restore.length} state files from ${id}.${NC}\n`,
  );
  if (result.preRollbackSnapshotId) {
    process.stdout.write(
      `Saved your prior state as ${CYAN}${result.preRollbackSnapshotId}${NC}; undo this rollback with \`loki rollback to ${result.preRollbackSnapshotId}\`.\n`,
    );
  }
  process.stdout.write(`Run \`loki start\` to resume from the restored state.\n`);
  return 0;
}

// First real program of a deploy command: skips npx/bunx/pnpm dlx/yarn dlx wrappers and their flags.
function deployProgram(command: string): string {
  const toks = command.split(/\s+/).filter((t) => t !== "");
  let i = 0;
  for (;;) {
    const t = toks[i] ?? "";
    const next = toks[i + 1] ?? "";
    if (t === "npx" || t === "bunx") i += 1;
    else if ((t === "pnpm" || t === "yarn") && next === "dlx") i += 2;
    else break;
    while ((toks[i] ?? "").startsWith("-")) i += 1;
  }
  return toks[i] ?? "";
}

// loki rollback deploy: read-only. Reads the newest .loki/deploys/*.json (loki.deploy/1) and prints the
// provider rollback command for its deploy command. Exit 0 with a note when there is nothing to print.
/** What `loki deploy to` put somewhere is in the ship record, not in .loki/deploys: the command that takes each of those builds back. */
async function shipRollbacks(): Promise<string[]> {
  try {
    const [{ goesBackTo, linesFor, openMove, placeOf, reconcileRunCommand }, { standings }] = await Promise.all([import("../ship/environments.ts"), import("../ship/ledger.ts")]);
    const p = placeOf(process.cwd());
    return p.policy.targets.flatMap((target) => standings(linesFor(p.lines, target)).flatMap((s) => {
      if (s.target !== target.name || !s.commit || !s.deploy) return [];
      // a move with no recorded result cannot be taken back by its ID, so that command is not offered for it
      const open = openMove(p.lines, target, s.environment), back = goesBackTo(p.lines, target, s.environment);
      if (open?.reconcile) return [`${s.target} ${s.environment}: the last move recorded no result. First: ${reconcileRunCommand(target.name, s.environment, open.move.id)}`];
      if (open && open.move.data["end"] === "started") return [`${s.target} ${s.environment}: the last move recorded no result, so it cannot be taken back by its ID.${!back ? "" : target.exposure && s.environment === "production" ? ` Put ${back.slice(0, 12)} back in your pipeline.` : ` Put the earlier build back: loki deploy to ${s.environment} --target ${s.target} --commit ${back.slice(0, 12)}`}`];
      return [back ?
        `loki deploy rollback --target ${s.target} --environment ${s.environment} --expected-deploy ${s.deploy} --by "<name>" --reason "<why>"` :
        `${s.target} ${s.environment}: no earlier healthy build is recorded to go back to`];
    }));
  } catch {
    return []; // no repository or no readable record: only what .loki/deploys says is left
  }
}

async function printDeployRollback(json = false): Promise<number> {
  const ship = await shipRollbacks();
  const say = (matched: boolean, text: string, extra: Record<string, unknown> = {}): number => {
    if (ship.length) {
      const head = `Recorded by loki deploy to (not run by this command):\n  ${ship.join("\n  ")}`;
      text = matched ? `${head}\n${text}` : head;
      extra = { ...extra, ship };
      matched = true;
    }
    const body = json ? JSON.stringify({ matched, ...extra, message: text }) : text;
    process.stdout.write(`${body}\n`);
    return 0;
  };
  const ddir = resolve(lokiDir(), "deploys");
  let files: string[] = [];
  try {
    files = readdirSync(ddir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    files = [];
  }
  const newest = files[files.length - 1];
  if (newest === undefined) {
    return say(false, "No deploy to roll back: no deploy record");
  }
  let command = "";
  try {
    const rec = JSON.parse(readFileSync(resolve(ddir, newest), "utf-8")) as Record<string, unknown>;
    if (rec["schema"] !== "loki.deploy/1") throw new Error("schema");
    command = typeof rec["command"] === "string" ? rec["command"].trim() : "";
  } catch {
    return say(false, "No deploy to roll back: last deploy record unreadable");
  }
  const first = deployProgram(command);
  const hit = ROLLBACK_BY_PROGRAM.find((r) => r.programs.includes(first));
  if (hit === undefined) {
    return say(false, "No rollback command known for the last deploy's provider; roll back with the provider's own tooling");
  }
  if (hit.cmd !== undefined) {
    return say(true, `Last deploy: ${hit.provider}. Roll back with (not run by loki): ${hit.cmd}`, {
      provider: hit.provider,
      command: hit.cmd,
    });
  }
  return say(true, `Last deploy: ${hit.provider}. No CLI rollback: ${hit.manual}`, {
    provider: hit.provider,
    command: null,
    manual: hit.manual,
  });
}
