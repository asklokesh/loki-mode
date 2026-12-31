// The shapes of a wide change: one sentence, carried out in every repository it applies to. New folder: plan/ owns one goal cut into different parts and
// workspace/ a set of repositories listed by hand; nothing owned one change that is the same in many. No imports: the Hub's page reads this file too.
export const WIDE_STAGES = ["scoping", "scope_waiting", "pilot", "way_waiting", "rolling", "held", "done", "stopped"] as const;
export type WideStage = (typeof WIDE_STAGES)[number];
/** Where the scope put a repository. */
export const ITEM_PLACES = ["in", "out", "unsure", "unread"] as const;
export type ItemPlace = (typeof ITEM_PLACES)[number];
/** The work state of an "in" item. */
export const ITEM_STATES = ["none", "waiting", "running", "ended", "left_out"] as const;
export type ItemState = (typeof ITEM_STATES)[number];

/** person: the actor label; loki: "loki". */
export interface Who { kind: "person" | "loki"; id: string }
export const LOKI: Who = { kind: "loki", id: "loki" };
export interface Sign { id: string; kind: "text" | "symbol" | "references"; query: string; why: string;
  /** Who thought of it; absent: the first reading of the sentence. */
  from?: "person" | "model" | "found" | "pilot" }
/** text is redacted and cut to 200 characters by the index. */
export interface Hit { sign: string; path: string; line: number; text: string;
  /** Absent: the repository's own code. */
  kind?: "vendored" | "generated" }
export interface WideItem {
  /** The knowledge source's name; compared in lower case with the repositories a person is held to. */
  repo: string;
  /** The knowledge source's id. Not the source id of a run (ItemTry.source_id). */
  source_id: string;
  /** The checkout on this machine; null: place is "unread". */
  folder: string | null;
  place: ItemPlace;
  placed_by: Who;
  /** One line; for "unread" the cause. */
  reason: string;
  /** An automatic exclusion to restore only when its last selected dependency is withdrawn. */
  out_before_review?: { reason: string; sampled: boolean };
  /** At most 20 are kept; hits_total says how many were found. */
  hits: Hit[];
  hits_total: number;
  /** The search stopped at its own limit, so hits_total is "at least". */
  hits_more: boolean;
  owners: string[];
  /** Every read repository this one depends on, from declared edges. Only those placed "in" hold it back (waves.ts blockedBy). */
  needs: string[];
  /** Why its last start could not be made yet (another run is working there); gone once one is made. */
  blocked?: string | null;
  /** 0 = pilot, 1.. = waves, null = not in. */
  wave: number | null;
  pilot_why: string | null;
  state: ItemState;
  /** Newest last. */
  tries: ItemTry[];
  /** The person's note for the next try. */
  note: string | null;
  /** The package folders the lines are in, most lines first. */
  parts?: { path: string; hits: number }[];
  /** An "out" repository a person is asked to look at. */
  sampled?: boolean;
  /** Open pull requests of others in it: a note only. */
  open_elsewhere?: number;
}
export type PrState = "open" | "merged" | "closed";
export interface ItemTry {
  n: number;
  request_id: string | null;
  /** The source id of the run, as the run rows have it. */
  source_id: string | null;
  run_id: string | null;
  started_at: string;
  ended_at: string | null;
  /** The run's own label word, copied, never computed here. Null while it goes on, and when no run began. */
  label: string | null;
  pr_url: string | null;
  /** Null: no pull request, or its state is not read. */
  pr_state: PrState | null;
  cost_usd: number | null;
  way_sha256: string | null;
  /** The person's note this try was given. */
  note: string | null;
  /** Why no run began, or what a run that has not ended waits for. */
  said: string | null;
  /** The run's own reason when it did not make it, copied; equal reasons are asked about once. */
  why?: string | null;
  /** answer: a pass on what an owner asked for, or on red checks, on the pull request that is open. Absent: change. */
  kind?: "change" | "answer";
  /** The pull request is a draft (pr_state is open). */
  pr_draft?: boolean;
  pr_opened_at?: string | null;
  /** When the owners' comment was posted. */
  told_at?: string | null;
  /** The owner closed it without merging: their last words, as data. */
  owner_said?: string | null;
  /** The person who let this result stand although it is not good, so nobody is asked about it again. Its label stays what it is. */
  stood?: Who;
}
export interface Way {
  text: string; sha256: string; written_by: Who; written_at: string; from_runs: string[]; not_shown: string[];
  approved_by: Who | null; approved_at: string | null;
}
/** wave_size null: Loki proposes the sizes. */
export interface WidePlan { pilot: number; wave_size: number | null; ask_each_wave: boolean; at_once: number; draft_pr: boolean;
  /** Set by a person only: stop starting runs at this amount. */
  stop_at_usd?: number | null;
  /** Set by a person only: at most this many open pull requests per owner. */
  per_owner_open?: number | null;
  /** Answer review comments and red checks on the open pull requests where deps.unanswered can tell of one; absent: yes. */
  answer_owners?: boolean }
export interface WideExample { kind: "commit" | "issue" | "file"; ref: string; text_sha256: string }
/** One more search: what it looked for beside the first words, and which repositories it moved. */
export interface WideRound { n: number; from: "found" | "pilot" | "person"; signs_added: string[]; moved: string[]; at: string }
/** Where the old way still is. */
export interface WideLeft { at: string; places: number; repos: { repo: string; places: number; what: "open" | "merged" | "no_pr" | "left_out" | "said_no" | "new" | "out" }[]; /** Not searched, so what is left there is not known. */ unread?: string[] }
/** What the runs still to come may cost and take, from runs that ended. n: how many it rests on. */
export interface WideForecast { runs: number; usd_low: number | null; usd_high: number | null; minutes_low: number | null; minutes_high: number | null; from: "this hub" | "the pilot" | "nothing yet"; n: number }
export const PLAN_DEFAULT: WidePlan = { pilot: 3, wave_size: null, ask_each_wave: false, at_once: 3, draft_pr: true };
export interface Wave { n: number; repos: string[]; started_at: string | null; ended_at: string | null; let_go_by: Who | null }
export interface WideRecord {
  schema: 1;
  /** wc-<12 hex> */
  id: string;
  /** The organisation; null on a machine without them. */
  org: string | null;
  /** The user id whose reading rights the scope is read with; null: the owner of the machine. Never shown. */
  asker: string | null;
  /** Frozen at creation. */
  text: string; text_sha256: string;
  /** Only these repositories, as asked at creation; null: every one. */
  only: string[] | null;
  asked_by: Who; asked_at: string;
  stage: WideStage; stage_since: string;
  /** kind absent: wave. waits: the pull requests that others wait for. */
  held: { why: string; wave: number; repos: string[]; kind?: "wave" | "waits_merge" | "machine" | "amount" | "owner_no"; /** owner_no: whose no it is. */ owner?: string; waits?: { repo: string; pr_url: string | null; owners: string[] }[] } | null;
  /** from: the stage it was stopped in; absent on a record stopped before that was kept. */
  stopped: { by: Who; at: string; reason: string; from?: WideStage } | null;
  /** Given at creation, or written by Loki while scoping. */
  signs: Sign[];
  /** N of N: sources === read + unread, always. */
  read: { sources: number; read: number; unread: number };
  plan: WidePlan;
  scope_approved: { by: Who; at: string; items_sha256: string } | null;
  way: Way | null;
  waves: Wave[];
  items: WideItem[];
  trace_id: string;
  /** Number of the last event. */
  seq: number;
  example?: WideExample | null;
  rounds?: WideRound[];
  left?: WideLeft | null;
  forecast?: WideForecast | null;
  /** The version dependents are to use, as the person wrote it when the others were let go. */
  use_version?: string | null;
  /** Owners whose closing of a pull request a person has been asked about: each is asked about once. */
  owner_no?: string[];
}
export const WIDE_EVENT_KINDS = [
  "wide.created", "wide.scope.read", "wide.scope.proposed", "wide.scope.changed", "wide.scope.approved",
  "wide.wave.started", "wide.item.started", "wide.item.ended", "wide.wave.ended",
  "wide.way.written", "wide.way.edited", "wide.way.approved",
  "wide.held", "wide.let_go", "wide.item.again", "wide.item.left_out",
  "wide.stopped", "wide.resumed", "wide.done", "wide.undo.planned", "wide.undo.applied",
  "wide.scope.widened", "wide.owner.told", "wide.ready", "wide.left.read", "wide.answer.started",
] as const;
export type WideEventKind = (typeof WIDE_EVENT_KINDS)[number];
/** An event about one repository has data.repo, so a reader held to some repositories is shown only theirs. */
export interface WideEvent { seq: number; at: string; kind: WideEventKind; by: Who; data: Record<string, unknown> }

/** What the scope finder answers for a whole record. */
export interface ScopeRead { signs: Sign[]; items: WideItem[]; read: WideRecord["read"] }
/** What a pilot run did, for the way: already redacted. */
export interface RunStory { repo: string; run_id: string; label: string | null; did: string[]; tripped: string[] }
/** What taking one repository's change back would do, or did. why_not is a whole sentence; command does the same from a terminal. */
export interface UndoLine { repo: string; run_id: string; what: string; can: boolean; why_not: string | null; command: string | null }
/** waits: what a run that has not ended needs from a person; a run that ended with a question has not ended for a wide change. */
export interface Followed {
  ended: boolean; source_id: string | null; run_id: string | null; label: string | null; pr_url: string | null; pr_state: PrState | null; cost_usd: number | null; waits: string | null;
  /** The run's own reason when it did not make it. Absent: not given. */
  why?: string | null;
  /** The pull request is a draft; absent: not read. */
  pr_draft?: boolean;
  /** The owner's last words on a pull request they closed without merging, redacted. */
  owner_said?: string | null;
  /** The run was sealed VERIFIED and reads lower under today's rule; absent: not read. */
  lowered?: { sentence: string; why: string; todo: string } | null;
}
/** busy: another start holds this folder, so the item waits for the next pass and no try is written off. */
export type Started = { request_id: string } | { refused: string; busy?: boolean };
export type AskRole = "signs" | "place" | "pilot" | "way";

/** Everything the machine needs from outside. The Hub gives one set, the command line another, a stand-in a third. */
export interface WideDeps {
  now(): string;
  /** Write the record whole (record.ts save). The machine calls it before every start, so a kill never starts an item twice. */
  save(rec: WideRecord): void;
  /** Keep one event (record.ts appendEvent), then its audit row and its span. */
  emit(rec: WideRecord, e: WideEvent): void;
  /** Read every source and place it (scope.ts readScope), with the reading rights of rec.asker. */
  scope(rec: WideRecord): Promise<ScopeRead>;
  /** Start one run for an item. */
  start(rec: WideRecord, item: WideItem, brief: string, env: Record<string, string>): Promise<Started>;
  /** What became of a try, found by its change id when the request is no longer known. For an ended try it reads the pull request again. */
  follow(rec: WideRecord, item: WideItem, t: ItemTry): Promise<Followed>;
  stop(rec: WideRecord, item: WideItem, t: ItemTry): Promise<void>;
  story(rec: WideRecord, item: WideItem, t: ItemTry): Promise<RunStory>;
  undo(rec: WideRecord, item: WideItem, t: ItemTry, apply: boolean): Promise<UndoLine>;
  /** A model's answer as text, or null when no model answers. The prompt is masked before it leaves. */
  ask(role: AskRole, prompt: string): Promise<string | null>;
  /** One more search with other words (scope.ts widen); extra: the names the pilot's changes removed. Changes rec.signs, rec.items and rec.rounds. */
  widen?(rec: WideRecord, from: "found" | "pilot", extra: string[]): Promise<{ moved: string[] }>;
  /** Names in the lines a pilot's change removed, redacted. */
  removed?(rec: WideRecord, item: WideItem, t: ItemTry): Promise<string[]>;
  /** Search every source again for what is left of the old way (scope.ts lookAgain). */
  look?(rec: WideRecord): Promise<WideLeft>;
  /** Cost and minutes of runs that ended here before, newest first. */
  past?(rec: WideRecord): { usd: number; minutes: number }[];
  /** Tell the owners once, on the pull request itself. said: why nothing could be posted. */
  tell?(rec: WideRecord, item: WideItem, t: ItemTry): Promise<{ told: boolean; said: string | null }>;
  /** Whether an owner's comment or a red check on the open pull request has no answer yet, at which head. */
  unanswered?(rec: WideRecord, item: WideItem, t: ItemTry): Promise<{ head: string; what: string } | null>;
}

export type AfterEnd = "again" | "leave_out" | "stand";
/** What a person may do. Who asks is given beside it, never inside it. */
export type WideAct =
  | { act: "scope"; set?: { repo: string; to: "in" | "out"; reason: string }[]; pilot?: string[]; plan?: Partial<WidePlan>; go?: boolean }
  | { act: "way"; text?: string; approve?: boolean }
  /** all: the same decision for every item that has none. */
  | { act: "go"; items?: { repo: string; do: AfterEnd; note?: string }[]; all?: AfterEnd; note?: string; /** the others can go before the merge */ others?: boolean; use_version?: string }
  | { act: "stop"; reason: string };
export type ActCode = "not_waiting" | "nothing_in" | "unsure_left" | "undecided" | "no_reason" | "no_repo" | "bad_example" | "not_yours" | "bad_plan" | "bad_way" | "ended";
export type ActAnswer = { ok: true } | { ok: false; status: 400 | 403 | 404 | 409; code: ActCode; error: string; repos?: string[] };

export interface WideCounts {
  sources: number; read: number; unread: number; in: number; out: number; unsure: number; left_out: number;
  waiting: number; running: number; good: number; not_good: number; pr_open: number; pr_merged: number; pr_closed: number;
  /** Null when an ended try has no price; unpriced says how many have none. */
  spent_usd: number | null; unpriced: number;
}
/** A record as every reader gets it; the items come a page at a time. The Hub adds `needs`. */
export type WideSummary = Omit<WideRecord, "items" | "asker"> & { counts: WideCounts };

const WIDE_CHANGE = /^(wc-[0-9a-f]{12})\.[0-9a-f]{12}$/;
/** The wide change a run belongs to, from the run's change id (record.ts changeIdOf), or null. */
export const wideOfChange = (changeId: string | null | undefined): string | null => WIDE_CHANGE.exec(changeId ?? "")?.[1] ?? null;
