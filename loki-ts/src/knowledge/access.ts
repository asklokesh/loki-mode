// Who may read which source, decided from the snapshot a sync took (store.ts) and never from a guess. Three answers:
//   allowed   the keys of the snapshot the asker and the run both hold;
//   hidden    neither the name nor the count of the source is told: the asker (or the run) cannot read it;
//   refused   the snapshot is missing or older than its time to live, so nobody knows who may read it now. The whole query is refused.
import { LOCAL, SOURCE_KEY, type KnowledgeStore, type Snapshot, type SourceRow } from "./store.ts";

/** Who asks, and for which run. A source is read only when both can read it. */
export interface Who {
  asker: string;
  /** The account the run acts as in the source's system; absent when no run asks. */
  run?: string | null;
  /** What a Hub's sign-in proved about the asker: the organisation, their teams, their repositories. Never taken from the request. */
  holds?: readonly string[];
  /** The repositories they are held to (owner/repo, lower case): a source that is another repository is hidden. Absent or null: no such limit. */
  repos?: readonly string[] | null;
  /** The name the audit log records, when it is not the asker's own. */
  label?: string;
}
/** A person who signed in to a Hub. "local" is the owner of the machine, so a signed-in person can never be read as them, whatever their id is. */
export const signedIn = (userId: string): string => `user:${userId}`;
/** Everyone in the organisation. */
export const ORG = "org";
/** The repository a source is, or null for a tracker or a document store, which say themselves who may read what. */
const repoOf = (s: SourceRow): string | null => (s.kind === "code" ? s.name : s.kind === "code_host" ? s.location.replace(/^[a-z]+:/, "") : null)?.toLowerCase() ?? null;
const outside = (s: SourceRow, who: Who): boolean => !!who.repos && repoOf(s) !== null && !who.repos.includes(repoOf(s)!);
export const ME: Who = { asker: LOCAL };

/** A read that was refused. `code` is for a program, the message for a person. */
export class KnowledgeRefusal extends Error {
  constructor(readonly code: "stale_snapshot" | "unknown_source", message: string) {
    super(message);
  }
}

export function snapshotAge(s: Snapshot, now: Date): number {
  return Math.floor((now.getTime() - Date.parse(s.taken_at)) / 1000);
}

/** Older than its time to live, from the future, or with a date nobody can read: all stale. */
export function snapshotStale(s: Snapshot | null, now: Date): boolean {
  if (!s) return true;
  const age = snapshotAge(s, now);
  return !(age >= 0 && age <= s.ttl_s);
}

/** One of every list. No list at all is held by nobody: an entry with nothing in it came from a source nobody could name a reader of. */
const holds = (readers: readonly string[][], who: ReadonlySet<string>): boolean => readers.length > 0 && readers.every((l) => l.some((r) => who.has(r)));

/** The snapshot keys both the asker and the run hold, as the accounts this source's own last read proved to be theirs: a group another source saw them in
 *  may be one they left since, and that source's age is not looked at here. Empty: the source is hidden from them. No item is readable to someone who cannot read its source. */
export function heldKeys(store: KnowledgeStore, sourceId: string, snap: Snapshot, who: Who): string[] {
  return keysOf(snap, principals(store, who)(sourceId));
}
interface Principals {
  asker: ReadonlySet<string>;
  run: ReadonlySet<string> | null;
}
/** What the asker and the run hold in each source, read once for a whole query. */
function principals(store: KnowledgeStore, who: Who): (sourceId: string) => Principals {
  const asker = store.principalsBySource(who.asker);
  const run = who.run ? store.principalsBySource(who.run) : null;
  return (id) => ({ asker: new Set([...asker(id), ...(who.holds ?? [])]), run: run && run(id) });
}
function keysOf(snap: Snapshot, { asker, run }: Principals): string[] {
  const both = (readers: string[][]): boolean => holds(readers, asker) && (run === null || holds(readers, run));
  if (!both(snap.access[SOURCE_KEY] ?? [])) return [];
  return Object.entries(snap.access).filter(([, readers]) => both(readers)).map(([key]) => key);
}

/** The names (lower case) of the sources somebody could read when each was last read, however long ago that is: to hide what an answer made earlier for somebody
 *  else would show them, never to answer a new question from. */
export function lastReadable(store: KnowledgeStore, who: Who): Set<string> {
  const snapshots = store.snapshots(), them = principals(store, who), out = new Set<string>();
  for (const s of store.sources()) {
    const snap = snapshots.get(s.id);
    if (snap && !outside(s, who) && keysOf(snap, them(s.id)).length > 0) out.add(s.name.toLowerCase());
  }
  return out;
}

export interface Allowed {
  source: SourceRow;
  keys: string[];
}

/** The sources a query may read. Throws KnowledgeRefusal when a source the asker could read has a stale snapshot, or when `only` names nothing they can
 *  read (an unknown source and a hidden one get the same words). */
export function allowedSources(store: KnowledgeStore, who: Who, only?: string): Allowed[] {
  const out: Allowed[] = [];
  const stale: SourceRow[] = [];
  const wanted = store.sources().filter((s) => (only === undefined || s.id === only || s.name === only) && !outside(s, who));
  const snapshots = store.snapshots();
  const them = principals(store, who);
  for (const source of wanted) {
    const snap = snapshots.get(source.id) ?? null;
    const keys = snap ? keysOf(snap, them(source.id)) : [];
    if (snapshotStale(snap, store.now())) {
      const theirs = snap ? keys.length > 0 : who.asker === LOCAL;
      if (theirs) stale.push(source);
      continue;
    }
    if (keys.length > 0) out.push({ source, keys });
  }
  if (stale.length > 0) {
    const names = stale.map((s) => s.name).join(", ");
    throw new KnowledgeRefusal("stale_snapshot", `Refused: current read permissions for ${names} could not be verified. Refresh the permission snapshot: loki knowledge sync ${stale.length === 1 ? stale[0]!.name : ""}`.trim());
  }
  if (only !== undefined && out.length === 0) throw new KnowledgeRefusal("unknown_source", `No source named ${only} that you can read. See: loki knowledge sources`);
  return out;
}
