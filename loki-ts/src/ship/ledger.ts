// The ship record (#1006): one line for every deploy, rollback, yes, approval, database and incident of a repository, in the order they happened.
// New file: the repository record (util/repo_record.ts) owns runs and outcomes, and no module owned what was put where.
//   ~/.loki/repos/<repo>/ship.jsonl        one signed line per event
//   ~/.loki/repos/<repo>/deploys/<id>.json the signed statement of one deploy or rollback (loki.deploy/1, checked by `loki verify <file>`)
// A line opens a gate only when its signature holds against a key this machine has: a line somebody typed into the file reads as untrusted.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { signatureHolds } from "../integrations/delivery.ts";
import type { Obj } from "../engine10/types.ts";
import { DEPLOY_SCHEMA, pubFor, signDeployRecord, signingKeyProblem } from "../util/receipt_signer.ts";
import { appendLine, ensureSub, repoRecord, writeAtomic } from "../util/repo_record.ts";

export const ENVIRONMENTS = ["preview", "staging", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export const isEnvironment = (v: unknown): v is Environment => (ENVIRONMENTS as readonly unknown[]).includes(v);

export type ShipKind = "deploy" | "rollback" | "yes" | "approval" | "database" | "incident";
const KINDS: readonly string[] = ["deploy", "rollback", "yes", "approval", "database", "incident"];

export interface ShipLine {
  v: 1;
  id: string;
  kind: ShipKind;
  at: string;
  target: string | null;
  environment: Environment | null;
  commit: string | null;
  by: string | null; // the person who said it; null for what Loki did itself
  data: Obj;
}
export interface ReadLine extends ShipLine {
  trusted: boolean; // the signature holds against a key of this machine
}

export const newShipId = (now: Date): string => `ship-${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${randomBytes(3).toString("hex")}`;
export const shipFile = (recordDir: string): string => join(recordDir, "ship.jsonl");

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

function signed(body: Obj): Obj {
  const out = signDeployRecord(body);
  if (!out) throw new Error(`nothing was recorded: this machine has no usable signing key (${signingKeyProblem() ?? "none found"})`);
  return out;
}

/** Signs one line and appends it. Throws when it cannot be signed or written: an event nobody can check is not recorded as if it could be. */
export function appendShip(recordDir: string, line: Omit<ShipLine, "v">): ShipLine {
  const body: ShipLine = { v: 1, ...line };
  appendLine(shipFile(recordDir), signed(body as unknown as Obj));
  return body;
}

function parsed(text: string): ReadLine | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(j) || j["v"] !== 1 || typeof j["id"] !== "string" || !KINDS.includes(String(j["kind"])) || typeof j["at"] !== "string" || !isObj(j["data"])) return null;
  if (j["environment"] !== null && !isEnvironment(j["environment"])) return null;
  const { signature: _signature, ...body } = j;
  return { ...(body as unknown as ShipLine), trusted: signatureHolds(j, (kid) => pubFor(kid)) };
}

/** Every readable line in file order. A torn line is skipped; an unsigned or edited one is returned with trusted false. Never throws. */
export function readShip(recordDir: string): ReadLine[] {
  let text = "";
  try {
    text = readFileSync(shipFile(recordDir), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((l) => l.trim() !== "").flatMap((l) => {
    const line = parsed(l);
    return line ? [line] : [];
  });
}

// ---------- what is where ----------

/** live: it answers and was accepted; held: it is there and waits for a person; unknown: a move started or ended without anyone knowing what is there;
 *  empty: there is a database and no build yet. */
export interface Now { commit: string | null; state: "live" | "held" | "unknown" | "empty"; healthy: boolean; url: string | null }
export interface Standing extends Now { target: string; environment: Environment; deploy: string; at: string; verified: boolean; rehearsal: boolean; database: string | null }

/** Whether a commit was shipped with a VERIFIED receipt, from the newest deploy line that names it. */
const shippedVerified = (lines: readonly ReadLine[], commit: string | null): boolean => lines.findLast((l) => l.trusted && l.kind === "deploy" && l.commit === commit)?.data["verified"] === true;
export const nowOf = (l: ReadLine): Now | null => {
  const n = l.data["now"] as Now | undefined;
  return n && typeof n === "object" && ["live", "held", "unknown"].includes(n.state) ? n : null;
};
export const isMove = (l: ReadLine): boolean => l.trusted && (l.kind === "deploy" || l.kind === "rollback") && l.target !== null && l.environment !== null;

/** What is in each environment of each target now: the newest signed move of each. */
export function standings(lines: readonly ReadLine[]): Standing[] {
  const out = new Map<string, Standing>();
  const databases = new Map<string, string>();
  for (const l of lines.filter((x) => x.trusted && x.kind === "database")) {
    const key = `${l.target} ${l.environment}`;
    databases.set(key, String(l.data["id"]));
    out.set(key, { commit: null, state: "empty", healthy: false, url: null, target: l.target!, environment: l.environment!, deploy: l.id, at: l.at, verified: false, rehearsal: l.data["rehearsal"] === true, database: String(l.data["id"]) });
  }
  for (const l of lines.filter(isMove)) {
    const n = nowOf(l);
    if (n) out.set(`${l.target} ${l.environment}`, { ...n, target: l.target!, environment: l.environment!, deploy: l.id, at: l.at, verified: shippedVerified(lines, n.commit), rehearsal: l.data["rehearsal"] === true, database: databases.get(`${l.target} ${l.environment}`) ?? null });
  }
  return [...out.values()].sort((a, b) => a.target.localeCompare(b.target) || ENVIRONMENTS.indexOf(a.environment) - ENVIRONMENTS.indexOf(b.environment));
}

/** The lines a person reads: a move is written when it starts and again when it ends, and the start is left out once its end is there. A start with no
 *  end is a move that was interrupted, or is still running. An unsigned line ends nothing: it would hide a move that is running. */
export const settled = <L extends ShipLine & { trusted?: boolean }>(lines: readonly L[]): L[] => {
  const ended = new Set(lines.filter((l) => l.trusted !== false && l.data["end"] !== "started").map((l) => l.id));
  return lines.filter((l) => l.data["end"] !== "started" || !ended.has(l.id));
};

/** Writes the signed statement of one deploy or rollback and returns its path. `loki verify <path>` checks it offline. */
export function writeStatement(recordDir: string, id: string, fields: Obj): string {
  const path = join(ensureSub(recordDir, "deploys"), `${id}.json`);
  writeAtomic(path, `${JSON.stringify(signed({ schema: DEPLOY_SCHEMA, ...fields }), null, 2)}\n`);
  return path;
}

/** The record folder of the repository a folder belongs to, made when it is missing. */
export function shipRecordDir(repoDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return repoRecord(repoDir, { env }).dir;
}

/** An agent session of a run may not say yes, approve or read a secret: those belong to a person. */
export function sessionProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  return env["LOKI_E10_STAGE"] ? "this is an agent session of a Loki run; only a person can do this, from their own terminal" : null;
}

const PERSON = /^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,79}$/;
/** The person an action is recorded under: --by, else LOKI_ACTOR. A string that starts with "error:" is why there is none. */
export function personOf(by: string | null, env: NodeJS.ProcessEnv = process.env): string {
  const name = (by ?? env["LOKI_ACTOR"] ?? "").trim();
  if (!name) return "error: name the person: --by <name> (or set LOKI_ACTOR)";
  return PERSON.test(name) ? name : "error: --by takes one name or address of up to 80 letters, digits, spaces and . _ @ + -";
}
