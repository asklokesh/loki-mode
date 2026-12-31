// What is asked again at the last moment before an unattended merge or deploy: the recorded spend, who owns the changed paths, and whether what is
// running can be gone back to. Everything here only reads, and only ever adds a hold.
import { createHash } from "node:crypto";
import { safeGit } from "../util/safe_git.ts";
import { dataWaits, openSchemaWrite, atSetup, unfinishedAcceptance, type Place } from "./environments.ts";
import { readShipJournal, type Environment, type Standing } from "./ledger.ts";
import type { TargetSpec } from "./targets.ts";

export interface Spend { limit_usd: number | null; spent_usd: number; unmeasured?: boolean }
/** Who owned the changed paths when the change was decided. from..head are the changed paths; after: the owners once the change's own edit of an ownership file is in. */
export interface OwnersPin { from: string; head: string; owners: string; after?: string }
export type OwnersMoved = "same" | "moved" | "unread";
/** The owners one CODEOWNERS file gives one path. */
export type OwnersIn = (content: string, file: string, path: string) => readonly { owner: string }[];

export const costNote = (s: Spend): string | null =>
  s.unmeasured ? "The cost of an earlier run could not be measured, so it is not in the recorded spend." : null;

/** person: waiting does not clear this hold, a person does. */
export function lastMoment(a: { spend: Spend; owners?: OwnersMoved; recovery?: string | null }): { hold: string | null; person: boolean } {
  const { spend, owners, recovery } = a;
  const say = (hold: string, person: boolean) => ({ hold: [hold, costNote(spend)].filter(Boolean).join(" "), person });
  if (owners === "moved") return say("The owners of the changed paths are not the ones at the decision, so a person takes this change on.", true);
  if (owners === "unread") return say("The owners of the changed paths could not be read again, so Loki does not go on by itself.", false);
  if (spend.limit_usd !== null && spend.spent_usd > spend.limit_usd)
    return say(`The recorded spend of ${spend.spent_usd.toFixed(2)} USD passed your money limit of ${spend.limit_usd.toFixed(2)} USD.`, false);
  if (recovery) return say(recovery, false);
  return { hold: null, person: false };
}

const OWNER_FILES = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const pathsOf = (repoDir: string, from: string, head: string): string[] =>
  safeGit(repoDir, ["diff", "--name-only", "--no-renames", "-z", from, head]).split("\0").filter(Boolean).sort();

/** The owners of these paths as the CODEOWNERS file at a revision names them. Throws when the revision cannot be read. */
function ownersDigest(repoDir: string, rev: string, paths: readonly string[], ownersIn: OwnersIn): string {
  const file = OWNER_FILES.find((f) => safeGit(repoDir, ["ls-tree", "--name-only", rev, "--", f]).trim() !== "");
  const content = file ? safeGit(repoDir, ["cat-file", "blob", `${rev}:${file}`]) : "";
  const rows = paths.map((p) => [p, file ? [...new Set(ownersIn(content, file, p).map((o) => o.owner))].sort() : []]);
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}

/** null: they could not be read. tip is the base branch the change is decided against. */
export function pinOwners(repoDir: string, tip: string, head: string, ownersIn: OwnersIn): OwnersPin | null {
  try {
    const from = safeGit(repoDir, ["merge-base", tip, head]).trim();
    const paths = pathsOf(repoDir, from, head);
    return { from, head, owners: ownersDigest(repoDir, tip, paths, ownersIn),
      ...(paths.some((p) => OWNER_FILES.includes(p)) ? { after: ownersDigest(repoDir, head, paths, ownersIn) } : {}) };
  } catch {
    return null;
  }
}

export function ownersSince(repoDir: string, tip: string, pin: OwnersPin, merged: boolean, ownersIn: OwnersIn): OwnersMoved {
  try {
    const now = ownersDigest(repoDir, tip, pathsOf(repoDir, pin.from, pin.head), ownersIn);
    return now === pin.owners || (merged && now === pin.after) ? "same" : "moved";
  } catch {
    return "unread";
  }
}

/** Why an unattended deploy of this build could not be taken back now; null when it could. An empty place has no earlier build, and its first one is
 *  decided by the named yes it needs. guarded: the target can guard an automatic rollback. */
export function recoveryHold(p: Place, target: TargetSpec, environment: Environment, there: Standing | undefined, commit: string, guarded: boolean): string | null {
  const where = `${environment} of ${target.name}`;
  if (there?.commit === commit && there.state === "live" && there.healthy && atSetup(p.lines, target, there)) return null;
  if (!guarded) return `${target.name} cannot guard an automatic rollback, so Loki does not put a build in ${where} unattended. A person deploys it.`;
  if (!readShipJournal(p.recordDir).complete) return `The ship record could not be read in full, so there is no known way back for ${where}.`;
  const unfinished = unfinishedAcceptance([...p.lines], target.name, environment);
  if (unfinished) return unfinished;
  if (openSchemaWrite(p.lines, target.name, environment) || dataWaits(p.lines, target, environment).length)
    return `An earlier data change or reversal in ${where} is not finished, so a new one could not be taken back. A person looks first.`;
  if (!there || there.state === "empty") return null;
  if (!there.commit || there.state !== "live" || !there.healthy)
    return `What runs in ${where} is not known to be healthy, so there is no usable build to go back to.`;
  if (!atSetup(p.lines, target, there))
    return `The build in ${where} was recorded under another target configuration, so Loki cannot go back to it.`;
  return null;
}
