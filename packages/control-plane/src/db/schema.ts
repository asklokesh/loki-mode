import { sql } from "drizzle-orm";
import { customType, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { readCell } from "./unreadable.ts";

// JSON kept as text, read tolerantly: a damaged cell comes back as UNREADABLE (unreadable.ts) and never throws out of a query.
const jsonCell = (asObject: boolean) => customType<{ data: unknown; driverData: string }>({ dataType: () => "text", toDriver: (v) => JSON.stringify(v), fromDriver: (s) => readCell(s, asObject) });

export const sources = sqliteTable("sources", {
  id: text("id").primaryKey(),
  firstSeen: text("first_seen").notNull(),
  lastSeen: text("last_seen").notNull(),
});

export const events = sqliteTable("events", {
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  ts: text("ts").notNull(),
  type: text("type").notNull(),
  stage: text("stage"),
  data: jsonCell(true)("data").notNull(),
  lineSha256: text("line_sha256").notNull(),
  receivedAt: text("received_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.sourceId, t.runId, t.seq] }),
  index("events_run_seq").on(t.runId, t.seq),
  index("events_run_type").on(t.runId, t.type, t.seq), // SQLite holds no statistics here and walked every event of a type for each chunk of runs
  index("events_type_ts").on(t.type, t.ts),
  index("events_received").on(t.receivedAt),
]);

// A projection rebuilt from `events` by fold(); never written any other way.
export const runs = sqliteTable("runs", {
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  originRepo: text("origin_repo"),
  originHost: text("origin_host"), // Original Git authority at run start. Older runs have no recorded host.
  issueRef: text("issue_ref"),
  taskSource: text("task_source"),
  provider: text("provider"),
  model: text("model"),
  startedAt: text("started_at"),
  endedAt: text("ended_at"),
  verdict: text("verdict"), // the word of the run's own log, except a VERIFIED whose receipt no longer reads so: that is NOT_PROVEN here, for every reader (reread says why)
  prUrl: text("pr_url"),
  prDraft: integer("pr_draft"),
  costUsd: real("cost_usd"),
  partialUsd: real("partial_usd").notNull(),
  measuredSessions: integer("measured_sessions").notNull(),
  totalSessions: integer("total_sessions").notNull(),
  tokenSessions: integer("token_sessions"), // FC-44: cost events that carried usage; null on rows ingested before it existed
  inputTokens: integer("input_tokens").notNull(), // L002: uncached input only (0007 recomputes older rows, which folded cache tokens in)
  outputTokens: integer("output_tokens").notNull(),
  cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
  cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
  fixRounds: integer("fix_rounds").notNull().default(0), // fix.round events
  escalations: integer("escalations").notNull().default(0), // escalated + route.escalated events
  size: text("size"), // the plan stage's task size (small, normal, large); null when the run never sized
  wallS: real("wall_s"),
  lastSeq: integer("last_seq").notNull(),
  lastEventAt: text("last_event_at"),
  tampered: integer("tampered").notNull(),
  conflict: integer("conflict").notNull().default(0),
  groupId: text("group_id"),
  unitId: text("unit_id"),
  attested: integer("attested"), // EL-FC08b: null = never evaluated (reads as unattested)
  sigChecked: integer("sig_checked"), // log seal signature verified against a configured key
  integrityKeyFp: text("integrity_key_fp"), // key-set fingerprint the integrity result was computed under; a change triggers a boot recompute
  integrityReasons: text("integrity_reasons"), // JSON string[]
  reread: text("reread"), // the receipt of a run sealed VERIFIED, read under today's rule (server/runs.ts underReceipt): "" it stands, a sentence why it does not, null it was not read on this machine
  changeId: text("change_id"), // A1: run.started data.change_id, else the run id; null only on a row an older Loki wrote (the boot sync fills it)
  // RELEASE C runner identity, from run.started (e10ext/runner_report.ts recordedRunner); null on a run an older Loki wrote
  runnerId: text("runner_id"),
  runnerName: text("runner_name"),
  runnerWhere: text("runner_where"),
  runnerPool: text("runner_pool"),
  lokiVersion: text("loki_version"),
  actor: text("actor"),
  startedBy: text("started_by"),
  session: text("session"), // #850, from run.started: attended | unattended | ci; null on a run an older Loki wrote, as the two below
  trigger: text("trigger"), // hub | queue | github:<event> | ci | cli
  loginKind: text("login_kind"), // subscription | oauth_token | api_key | bedrock | vertex | foundry
  orgId: text("org_id"), // #991: the tenant the run belongs to (tenancy.ts tenantOf): the organisation holding its repository, else the owner's
  traceId: text("trace_id"), // from run.started: the 32 hex the run's spans share
  goalId: text("goal_id"), // from run.started: the long goal the run is a part of
  labelVersion: integer("label_version"), // from run.started: which wording of the labels the run was named under
}, (t) => [
  primaryKey({ columns: [t.sourceId, t.runId] }),
  index("runs_started").on(t.startedAt),
  index("runs_ended").on(t.endedAt),
  index("runs_verdict").on(t.verdict),
  index("runs_group").on(t.groupId),
  index("runs_change").on(t.changeId),
  index("runs_issue").on(t.issueRef),
  index("runs_runner").on(t.runnerId),
  index("runs_org").on(t.orgId),
]);

// A1 CHANGE GRAPH: one row per Change, a projection folded from the runs rows of the change plus its change events (policy.decided,
// approval.recorded, deploy.recorded, change.linked). Never written any other way: runs.ts rebuildChange (in the same transaction as the run
// rebuild) and syncChanges (boot) are its only writers. PR state is not here: pr_state is a cache, joined when read.
export const changes = sqliteTable("changes", {
  changeId: text("change_id").primaryKey(),
  requestRef: text("request_ref"), // the issue ref of the change's runs, else the last change.linked rel "request"
  repo: text("repo"), // origin repo of the latest run
  status: text("status").notNull(), // running | deployed (last signed deploy succeeded) | deploy_<status> for any other deploy status (deploy_started, deploy_failed, deploy_rolled_back) | pr_opened | completed | recorded (facts but no run)
  prUrl: text("pr_url"),
  verdict: text("verdict"), // the verdict of the last finished run
  lastRunId: text("last_run_id"),
  lastSourceId: text("last_source_id"),
  runCount: integer("run_count").notNull(),
  tampered: integer("tampered").notNull(), // 1 when any run of the change is tampered
  costUsd: real("cost_usd"), // null when any run is unpriced, never a fake sum
  partialUsd: real("partial_usd").notNull(),
  measuredSessions: integer("measured_sessions").notNull(),
  totalSessions: integer("total_sessions").notNull(),
  inputTokens: integer("input_tokens").notNull(),
  outputTokens: integer("output_tokens").notNull(),
  cacheReadTokens: integer("cache_read_tokens").notNull(),
  cacheCreationTokens: integer("cache_creation_tokens").notNull(),
  decisionCount: integer("decision_count").notNull(),
  approvalCount: integer("approval_count").notNull(),
  deployStatus: text("deploy_status"),
  deployEnv: text("deploy_env"),
  deployAt: text("deploy_at"),
  firstSeen: text("first_seen"),
  lastSeen: text("last_seen"),
  orgId: text("org_id"), // #991: the tenant of its latest run
}, (t) => [
  index("changes_last_seen").on(t.lastSeen),
  index("changes_repo").on(t.repo),
  index("changes_org").on(t.orgId),
]);

// Append-only record of destructive operator actions (run removal, prune). Written before the delete runs.
export const audit = sqliteTable("audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ts: text("ts").notNull(),
  action: text("action").notNull(),
  actor: text("actor").notNull(),
  detail: jsonCell(false)("detail").notNull(),
  orgId: text("org_id"), // #991: the tenant whose record was touched
});

// LOCAL-ONLY: written by local discovery (shipper/discover.ts), never by /v1/ingest. realpath is never returned over the API.
export const localRepos = sqliteTable("local_repos", {
  sourceId: text("source_id").primaryKey(),
  realpath: text("realpath").notNull(),
  name: text("name").notNull(),
  discoveredAt: text("discovered_at").notNull(),
});

// Audit trail of UI-initiated actions (start, stop, retry, resume, answer, config write).
export const actions = sqliteTable("actions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ts: text("ts").notNull(),
  actor: text("actor").notNull(),
  kind: text("kind").notNull(),
  target: text("target"),
  result: text("result").notNull(),
  detail: text("detail"),
  orgId: text("org_id"), // #991: the tenant whose record was touched, else the actor's
}, (t) => [index("actions_ts").on(t.ts), index("actions_org_ts").on(t.orgId, t.ts)]);

// Ask Loki: async read-only Q&A jobs over runs, receipts, repos and issues (CP-ASK).
export const askThreads = sqliteTable("ask_threads", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  repo: text("repo"), // the repo chip; null = all repos
  provider: text("provider").notNull(),
  model: text("model"),
  title: text("title"),
  orgId: text("org_id"), // #991
});

// role: user | assistant. status: queued | running | done | failed | timeout | over_budget | interrupted
export const askMessages = sqliteTable("ask_messages", {
  id: text("id").primaryKey(),
  threadId: text("thread_id").notNull().references(() => askThreads.id),
  seq: integer("seq").notNull(),
  role: text("role").notNull(),
  text: text("text").notNull(),
  status: text("status").notNull(),
  workerPid: integer("worker_pid"),
  pgid: integer("pgid"),
  costUsd: real("cost_usd"),
  error: text("error"),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
}, (t) => [
  uniqueIndex("ask_messages_thread_seq").on(t.threadId, t.seq),
  index("ask_messages_status").on(t.status),
]);

// kind: delta | tool_use | tool_result | result | error. payload is a JSON string.
export const askEvents = sqliteTable("ask_events", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull().references(() => askMessages.id),
  seq: integer("seq").notNull(),
  kind: text("kind").notNull(),
  payload: text("payload").notNull(),
  ts: text("ts").notNull(),
}, (t) => [
  uniqueIndex("ask_events_message_seq").on(t.messageId, t.seq),
]);

// Last GitHub state read for a run's pull request (merged, open, closed unmerged). A cache of a lookup, never a projection of events: runs rows are rebuilt from
// events, this table is not. A failed lookup writes nothing, so "unknown" is never stored as "not merged".
export const prState = sqliteTable("pr_state", {
  prUrl: text("pr_url").primaryKey(),
  state: text("state").notNull(), // merged | open | closed
  mergedAt: text("merged_at"),
  checkedAt: text("checked_at").notNull(),
  draft: integer("draft"), // 1 while GitHub says the pull request is a draft, 0 when it says it is not, null when it was never read
});

// A person's "I have seen this" on a piece of work, kept on the server so every browser agrees. The row holds only for the attempt it was given on:
// a later source or run takes the work back to Needs you without anyone removing the row.
export const workAcks = sqliteTable("work_acks", {
  workId: text("work_id").primaryKey(), // the id GET /v1/work gives the piece of work
  runId: text("run_id").notNull(),
  sourceId: text("source_id"), // null for pre-upgrade marks whose original source cannot be proven
  actor: text("actor").notNull(),
  at: text("at").notNull(),
});

// The work index (migration 0037): one row per piece of work, kept as events arrive (routes/work.ts syncWork), so the list, its counts, its sort and its pages are read
// from here and not from every run. state is one of queued, running, waiting, ready, merged, closed. work_runs says which runs are the attempts of which piece.
export const workIndex = sqliteTable("work_index", {
  id: text("id").primaryKey(), // the id GET /v1/work gives the piece of work
  orgId: text("org_id"),
  originRepo: text("origin_repo"),
  state: text("state").notNull(),
  closedBecause: text("closed_because"), // stopped | done | given_up | pr_closed | seen, only for a closed piece
  bucket: text("bucket").notNull(), // needs | running | delivered | history: the four lists the pages use until they move
  waitingOn: text("waiting_on"),
  proofLabel: text("proof_label").notNull(), // verified | tested | not_proven | failed | not_checked
  proofProven: integer("proof_proven").notNull().default(0),
  proofTotal: integer("proof_total").notNull().default(0),
  title: text("title").notNull(),
  askedBy: text("asked_by"),
  issueRef: text("issue_ref"),
  changeId: text("change_id"),
  goalId: text("goal_id"),
  latestSource: text("latest_source").notNull(),
  latestRun: text("latest_run").notNull(),
  startedAt: text("started_at"),
  updatedAt: text("updated_at").notNull(),
  stateSince: text("state_since").notNull(),
  costUsd: real("cost_usd"), // null when a session of it reported no price
  attempts: integer("attempts").notNull().default(1),
  risk: text("risk"), // high | medium | low, null when no reading is stored
  riskRank: integer("risk_rank").notNull().default(3),
  harm: text("harm"), // record | refused | secret: what could cause harm if nobody looks, null for the rest
  dueAt: text("due_at"), // when it goes on by itself, null when it waits for a person
  cause: text("cause"), // what it waits for with the numbers and ids taken out: pieces of work with the same cause in one repository are one row of Needs you
  hidden: integer("hidden").notNull().default(0),
  answered: integer("answered").notNull().default(0),
  search: text("search").notNull().default(""), // lower case: title, repository, person, issue and the text of the request
}, (t) => [
  index("work_index_state_updated").on(t.state, t.updatedAt, t.id),
  index("work_index_updated").on(t.updatedAt, t.id),
  index("work_index_started").on(t.startedAt, t.id),
  index("work_index_org").on(t.orgId),
  index("work_index_repo").on(t.originRepo),
]);
export const workRuns = sqliteTable("work_runs", {
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  workId: text("work_id").notNull(),
}, (t) => [primaryKey({ columns: [t.sourceId, t.runId] }), index("work_runs_work").on(t.workId), index("work_runs_run").on(t.runId)]);

// D3 ACCURACY LEDGER (migration 0013): what later happened to each pull request a Change opened, read through gh by the refresh pass in
// server/repos.ts (LOKI_CP_ACCURACY=1 on a loopback-bound server; off, nothing writes or reads GitHub for it). Keyed by pr_url, like pr_state,
// but its own table so /v1/pr-state is untouched and the ledger can be dropped without breaking it. Only validated values are stored: a state
// enum, ISO times, 40-hex shas, a rule enum and a revert reference (a sha or a pull request number); never a title, body, branch or author.
export const prOutcomes = sqliteTable("pr_outcomes", {
  prUrl: text("pr_url").primaryKey(),
  repo: text("repo").notNull(), // owner/name from the pull request URL, lower case
  state: text("state"), // merged | open | closed (closed without merge) | null when gh never answered for it
  mergedAt: text("merged_at"),
  mergeSha: text("merge_sha"), // GitHub's mergeCommit oid: the merge, squash or last rebased commit
  headSha: text("head_sha"), // the pull request's head commit (headRefOid)
  baseDefault: integer("base_default"), // 1 merged into the default branch, 0 another base, null not known
  revert: text("revert"), // reverted | none (the scan covered the merge and found no revert) | null not determined; reverted changes only by withdrawal (two complete covering scans without it) or an owner override
  revertRule: text("revert_rule"), // trailer ("This reverts commit <sha>" on the default branch) | revert_pr (a merged pull request whose body says "Reverts owner/name#N")
  revertRef: text("revert_ref"), // the reverting commit sha, or the reverting pull request number
  revertAt: text("revert_at"), // when the reverting commit was committed or the reverting pull request merged
  observedAt: text("observed_at"), // when the current revert value was first observed
  revertMisses: integer("revert_misses").notNull().default(0), // consecutive complete scans covering the recorded revert's time that no longer found it
  withdrawnAt: text("withdrawn_at"), // a recorded revert withdrawn after two such scans: when, and the rule and reference it had
  withdrawnRule: text("withdrawn_rule"),
  withdrawnRef: text("withdrawn_ref"),
  override: text("override"), // an owner correction: reverted | not_reverted, null for none (POST /v1/stats/accuracy/override, audited)
  overrideBy: text("override_by"),
  overrideAt: text("override_at"),
  overrideReason: text("override_reason"),
  revertCheckedAt: text("revert_checked_at"), // the last revert scan that covered this merge and confirmed the current value (kept needs it N days after the merge)
  checkedAt: text("checked_at").notNull(), // the last refresh that wrote this row
}, (t) => [index("pr_outcomes_repo").on(t.repo)]);

// ---- Tenancy (lane A4, migration 0010; on by default since #991). Every run, change, action, audit row, queue item, campaign and Ask thread carries
// the tenant it belongs to in org_id. The rest (events, decisions, claims, messages, campaign items) belong through the row they hang on. ----
// Organisations, teams, users, memberships with a role, projects and their repositories, and API tokens. A token is stored only as the sha256 of its
// secret; the secret is shown once at creation and never stored, logged or returned again.
export const orgs = sqliteTable("orgs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  owner: integer("owner").notNull().default(0), // #991: 1 on the one tenant of the person who runs this Hub, which holds every record no other organisation does
  companyId: text("company_id"), // #1028: the company it is part of; null: of none
});

// ---- Companies (#1028, db/company.ts). A company is several organisations of one Hub. It holds no record of its own: runs, facts and settings stay each
// organisation's. role: admin (which organisations are in it, and who may read it) | viewer (reads its organisations' runs and figures).
export const companies = sqliteTable("companies", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
});
export const companyMembers = sqliteTable("company_members", {
  companyId: text("company_id").notNull(),
  userId: text("user_id").notNull(),
  role: text("role").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.companyId, t.userId] }), index("company_members_user").on(t.userId)]);
// What a member of an organisation is held to: a team's repositories, or one repository. No row: the whole organisation, as their role says.
export const memberScopes = sqliteTable("member_scopes", {
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  scope: text("scope").notNull(), // team | repository
  subject: text("subject").notNull(), // the team's id, or owner/repo in lower case
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId, t.scope, t.subject] })]);

export const teams = sqliteTable("teams", {
  orgId: text("org_id").notNull().references(() => orgs.id),
  id: text("id").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  provisioned: integer("provisioned").notNull().default(0), // #860: 1 when the identity provider keeps it (a SCIM group)
}, (t) => [primaryKey({ columns: [t.orgId, t.id] })]);

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email"),
  name: text("name"),
  createdAt: text("created_at").notNull(),
});

// role: owner | admin | operator | member | viewer | worker (tenancy.ts ROLE_SCOPES; worker is a queue worker's service token)
export const memberships = sqliteTable("memberships", {
  orgId: text("org_id").notNull().references(() => orgs.id),
  userId: text("user_id").notNull().references(() => users.id),
  role: text("role").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId] }), index("memberships_user").on(t.userId)]);

export const teamMembers = sqliteTable("team_members", {
  orgId: text("org_id").notNull(),
  teamId: text("team_id").notNull(),
  userId: text("user_id").notNull().references(() => users.id),
}, (t) => [primaryKey({ columns: [t.orgId, t.teamId, t.userId] })]);

export const projects = sqliteTable("projects", {
  orgId: text("org_id").notNull().references(() => orgs.id),
  id: text("id").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.id] })]);

// repo: as the UI names it. Only a full owner/repo entry grants a scoped token access to that repository's runs (tenancy.ts orgRepos).
export const projectRepos = sqliteTable("project_repos", {
  orgId: text("org_id").notNull(),
  projectId: text("project_id").notNull(),
  repo: text("repo").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.projectId, t.repo] })]);

// B3 BUDGETS (migration 0014): the repositories whose runs are a team's, for a team budget and team metering. Written only by `loki control
// tenancy team repos` (the owner), never from a checkout's declared scope. A repository must already be one of the organisation's repositories
// and may be in several teams: its usage counts toward each, so team figures do not sum to the organisation's. repo is owner/repo, lower case.
export const teamRepos = sqliteTable("team_repos", {
  orgId: text("org_id").notNull(),
  teamId: text("team_id").notNull(),
  repo: text("repo").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.teamId, t.repo] }), index("team_repos_repo").on(t.orgId, t.repo)]);

// How long an organisation keeps a kind of record (#992, db/prune.ts RETENTION_KINDS), set by its admin. No row: kept.
export const retention = sqliteTable("retention", {
  orgId: text("org_id").notNull(),
  kind: text("kind").notNull(),
  days: integer("days").notNull(),
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.kind] })]);

// What an organisation's admin lets a person or a project spend in a calendar month, UTC (#862, db/caps.ts). No row, no limit: Loki has none of its own.
// scope: person (the name a run records) or project (owner/repo, or the id of one of the organisation's projects); subject "*": each one without a row.
export const spendCaps = sqliteTable("spend_caps", {
  orgId: text("org_id").notNull(),
  scope: text("scope").notNull(),
  subject: text("subject").notNull(),
  usdMicros: integer("usd_micros").notNull(),
  warnPct: integer("warn_pct").notNull().default(80),
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.scope, t.subject] })]);

// What a run was told it may spend under a cap or a pool, held until the run's own cost is known (db/caps.ts). month: the cap month it counts in.
export const budgetReservations = sqliteTable("budget_reservations", {
  orgId: text("org_id").notNull(),
  runId: text("run_id").notNull(),
  grp: text("grp").notNull(), // the goal whose parts share this hold, else the run id
  caller: text("caller").notNull(), // "owner", or "run:<item>" for a queue worker's run token
  person: text("person"),
  repo: text("repo"),
  usdMicros: integer("usd_micros").notNull(),
  seenMicros: integer("seen_micros").notNull(), // what the run had reported when this was granted
  endedSeen: text("ended_seen"), // the end it had reported then (a resume)
  month: text("month").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.runId] })]);

// Where an organisation lets its code be sent (#997, db/endpoints.ts): the hosts of the model endpoints an admin listed. No row: no list, every endpoint.
export const modelEndpoints = sqliteTable("model_endpoints", {
  orgId: text("org_id").notNull(),
  host: text("host").notNull(), // a host name, with a port when only that port is meant
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.host] })]);
// The held-out count of a model an organisation checks with that Loki does not ship as a checker: how often it read a wrong change as VERIFIED.
export const checkerCounts = sqliteTable("checker_counts", {
  orgId: text("org_id").notNull(),
  model: text("model").notNull(),
  labelVersion: integer("label_version").notNull(), // the label definitions it was counted under; others need a count of their own
  wrongCases: integer("wrong_cases").notNull(),
  wrongVerified: integer("wrong_verified").notNull(),
  source: text("source").notNull(), // where the count can be read
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.model, t.labelVersion] })]);

// Where the audit records are sent as they come (#861, server/audit_stream.ts). org_id '' : every organisation's. secret_ref names a place, never the secret.
export const auditSinks = sqliteTable("audit_sinks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull().default(""),
  url: text("url").notNull(), // https://, syslog:// or syslog+tls://
  secretRef: text("secret_ref"),
  authHeader: text("auth_header"), // the header the secret goes in; none: it signs the body
  marks: text("marks").notNull(), // JSON {source: [time, id]}: what was delivered
  failures: integer("failures").notNull().default(0), // in a row
  nextAt: text("next_at").notNull(),
  lastOkAt: text("last_ok_at"),
  lastError: text("last_error"),
  createdAt: text("created_at").notNull(),
});

// ---- Sign-in through an identity provider (#860, db/people.ts). One provider per organisation: OIDC or SAML. secret_ref names where the client secret is
// (env:NAME or file:/path), never the secret. group_roles: JSON {group: role}; default_role null: a person in none of those groups is refused.
export const ssoProviders = sqliteTable("sso_providers", {
  orgId: text("org_id").primaryKey(),
  kind: text("kind").notNull(), // oidc | saml
  issuer: text("issuer").notNull(), // the OIDC issuer URL, or the SAML provider's entity id
  clientId: text("client_id"), // oidc
  secretRef: text("secret_ref"), // oidc
  ssoUrl: text("sso_url"), // saml: where its sign-in page is
  idpCert: text("idp_cert"), // saml: the certificate its answers are signed with (public)
  baseUrl: text("base_url").notNull(), // this Hub's own address, as a browser reaches it
  defaultRole: text("default_role"),
  groupClaim: text("group_claim").notNull().default("groups"),
  groupRoles: text("group_roles").notNull().default("{}"),
  updatedAt: text("updated_at").notNull(),
  domains: text("domains").notNull().default("[]"), // JSON string[] of lower case e-mail domains that find this provider
  required: integer("required").notNull().default(0), // 1: everyone of the organisation signs in through it
  draft: text("draft"), // JSON ProviderIn waiting for a test; null when none
  lastTest: text("last_test"), // JSON {at, by, ok, email, name, groups, role, error, draft_sha256}
});
// A sign-in that was started and not finished: used once, gone after ten minutes. id is a hash; the browser holds the value.
export const ssoRequests = sqliteTable("sso_requests", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  data: text("data").notNull(),
  expiresAt: text("expires_at").notNull(),
});
// What the identity provider calls a member: subject (issuer and its own id, set at the first sign-in), external_id (SCIM), active (SCIM, or an admin who removed them; 0: may not sign in).
export const identities = sqliteTable("identities", {
  orgId: text("org_id").notNull(),
  userId: text("user_id").notNull(),
  subject: text("subject"),
  externalId: text("external_id"),
  active: integer("active").notNull().default(1),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  email: text("email"), // what this organisation's provider calls the person: kept here, never in users, which every organisation shares
  name: text("name"),
}, (t) => [primaryKey({ columns: [t.orgId, t.userId] }), uniqueIndex("identities_subject").on(t.orgId, t.subject)]);

// A user token (user_id set: its scopes are capped by that user's role in the org) or a service token (user_id null: role set, capped by it).
// secret_sha256: hex sha256 of the secret part; compared in constant time. scopes: JSON string[].
export const apiTokens = sqliteTable("api_tokens", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  orgId: text("org_id").notNull().references(() => orgs.id),
  userId: text("user_id").references(() => users.id),
  role: text("role"),
  scopes: text("scopes").notNull(),
  secretSha256: text("secret_sha256").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at"),
  revokedAt: text("revoked_at"),
  lastUsedAt: text("last_used_at"),
}, (t) => [uniqueIndex("api_tokens_org_name").on(t.orgId, t.name)]);


// ---- Work queue (lane B1, migration 0011). Dark: only a server started with LOKI_QUEUE=control mounts /v1/queue (routes/queue.ts), the only
// reader and writer of this table, so with the switch off nothing reads or writes it. id is minted by the server. kind: start (a `loki start <ref>`
// item from `loki queue`) | trigger.job (a trigger server job). request: JSON of what to run (the reference, never a secret or a reply URL).
// state: queued | leased | done | failed | cancelled. attempts: leases that expired (a worker died or stopped); at max_attempts the item fails.
// dedupe_key: a retried enqueue with the same key returns the open item instead of a second one (unique among open items only, so a finished
// item's key can be queued again, as the file queue lets a processed ref be added again). The lease token is stored only as its sha256.
export const queueOperationKeys = sqliteTable("queue_operation_keys", {
  digest: text("digest").primaryKey(),
  startReceipt: text("start_receipt"),
});

export const queueItems = sqliteTable("queue_items", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  repo: text("repo"),
  ref: text("ref").notNull(),
  request: text("request").notNull(),
  changeId: text("change_id"),
  dedupeKey: text("dedupe_key"),
  state: text("state").notNull(),
  priority: integer("priority").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  leaseOwner: text("lease_owner"),
  leaseTokenSha256: text("lease_token_sha256"),
  leaseExpiresAt: text("lease_expires_at"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  leasedAt: text("leased_at"),
  finishedAt: text("finished_at"),
  lastError: text("last_error"),
  result: text("result"),
  orgId: text("org_id"), // #991: the tenant of its repository
  leaseActor: text("lease_actor"), // authenticated actor, separate from the worker-supplied name
  leaseEpoch: integer("lease_epoch").notNull().default(0), // raised by every lease; a write carrying an older one is refused
  heldReason: text("held_reason"), // set: the item waits for a person and is never leased (state stays queued)
  heldCause: text("held_cause"),
  heldAt: text("held_at"),
  notNowSince: text("not_now_since"), // the first not-now hand-back of this stretch; 24 hours of them hold the item
  losses: integer("losses").notNull().default(0), // expired leases since the last new checkpoint; three hold the item
  lastCheckpoint: text("last_checkpoint"),
  traceId: text("trace_id"), // set at enqueue, sent with the claimed item, so the run it becomes joins one trace
}, (t) => [
  index("queue_items_pick").on(t.state, sql`${t.priority} desc`, t.createdAt),
  index("queue_items_lease").on(t.state, t.leaseExpiresAt),
  index("queue_items_repo").on(t.state, t.repo),
  index("queue_items_ref").on(t.ref),
  index("queue_items_finished").on(t.state, t.finishedAt),
  index("queue_items_dedupe").on(t.dedupeKey),
  uniqueIndex("queue_items_dedupe_open").on(t.dedupeKey).where(sql`${t.state} in ('queued', 'leased') and ${t.dedupeKey} is not null`),
]);

// B2 CAMPAIGNS (migration 0012; created only, 0011's queue_items is untouched). Dark: routes/campaigns.ts is the only reader and writer, and it
// runs only on a server started with LOKI_QUEUE=control. A campaign is a named, sealed set of issue items run through the work queue with a
// concurrency limit and optional stop conditions. state: draft | running | paused | done | stopped. spec_sha256 is the sha256 of the item list
// as the client sent it (one ref per line, in order); a create replayed with the same name and spec answers with this row, a different spec is a
// 409. sealed: 1 once every expected item is stored and their hash equals spec_sha256; only a sealed campaign starts. generation counts resumes:
// the queue dedupe key of an item is camp:<id>:<seq>:<generation>, so an enqueue replayed inside one generation never doubles an item.
export const campaigns = sqliteTable("campaigns", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  kind: text("kind").notNull().default("issues"), // issues: each item is an issue. instruction is only found on stored rows: a create with it is refused (loki wide)
  instruction: text("instruction"), // only on stored rows of kind instruction: its text
  specSha256: text("spec_sha256").notNull(),
  state: text("state").notNull(),
  sealed: integer("sealed").notNull().default(0),
  itemsExpected: integer("items_expected").notNull(),
  concurrency: integer("concurrency").notNull(),
  stopAfterFailures: integer("stop_after_failures"),
  maxRuns: integer("max_runs"),
  pr: integer("pr"), // 1 open a PR, 0 --no-pr, null the worker's own choice
  generation: integer("generation").notNull().default(0),
  stopReason: text("stop_reason"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  orgId: text("org_id"), // #991
}, (t) => [
  uniqueIndex("campaigns_name").on(t.name),
  index("campaigns_state").on(t.state),
]);

// One row per campaign item. state: pending (not in the queue) | queued (its queue item is open: queued or leased) | done | failed | cancelled |
// skipped (the issue was already open in the queue outside this campaign; never linked, never cancelled by it). The terminal state is copied here
// from the queue item when it finishes, so the queue's retention never makes a finished item read as pending. change_id is the queue item's.
export const campaignItems = sqliteTable("campaign_items", {
  campaignId: text("campaign_id").notNull(),
  seq: integer("seq").notNull(),
  ref: text("ref").notNull(),
  repo: text("repo").notNull(),
  path: text("path"), // only on stored rows of kind instruction: the local checkout the worker ran in
  state: text("state").notNull(),
  queueItemId: text("queue_item_id"),
  changeId: text("change_id"),
  runs: integer("runs").notNull().default(0),
  lastError: text("last_error"),
  updatedAt: text("updated_at").notNull(),
  finishedAt: text("finished_at"),
}, (t) => [
  primaryKey({ columns: [t.campaignId, t.seq] }),
  uniqueIndex("campaign_items_ref").on(t.campaignId, t.ref),
  index("campaign_items_state").on(t.campaignId, t.state, t.seq),
  index("campaign_items_queue").on(t.queueItemId),
  index("campaign_items_change").on(t.campaignId, t.changeId),
]);

// HUB DECISIONS (migration 0015, routes/decisions.ts): a person's fair / not fair decision on one item that holds a run awaiting review, keyed by
// the receipt it was made on (a newer receipt makes it stale), and the record that the run's pull request was marked ready. Never read by a gate.
export const runDecisions = sqliteTable("run_decisions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  receiptSha256: text("receipt_sha256").notNull(),
  itemId: text("item_id").notNull(),
  itemKind: text("item_kind").notNull(),
  itemFile: text("item_file"),
  itemRaw: text("item_raw").notNull(),
  decision: text("decision").notNull(),
  note: text("note"),
  actor: text("actor").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [index("run_decisions_run").on(t.sourceId, t.runId, t.receiptSha256, t.itemId, t.id)]);

export const runReady = sqliteTable("run_ready", {
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  receiptSha256: text("receipt_sha256").notNull(),
  prUrl: text("pr_url").notNull(),
  headSha: text("head_sha").notNull(),
  actor: text("actor").notNull(),
  items: text("items").notNull(),
  commentPosted: integer("comment_posted").notNull(),
  statusSet: integer("status_set").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.sourceId, t.runId, t.receiptSha256] })]);

// RUNNER REGISTRY (migration 0016, routes/runners.ts): the machines that report runs (org_id '' is the owner's), and which runner claimed a run.
export const runners = sqliteTable("runners", {
  orgId: text("org_id").notNull().default(""),
  id: text("id").notNull(),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  version: text("version"),
  capacity: integer("capacity"),
  holding: integer("holding"),
  whereKind: text("where_kind"), // RELEASE C: machine, container, pod or ci, as the runner reported it
  pool: text("pool"), // RELEASE C: the pool label the runner reported (LOKI_RUNNER_POOL, or the CI repository)
  // F5 (#828, migration 0018): the receipt signing key the runner reported (its kid and public JWK). A report is a claim and stores the key as "claimed";
  // only the owner marks it "trusted" or "revoked" (POST /v1/runners/:id/key). A report of a different kid replaces the key and sets it back to claimed.
  keyKid: text("key_kid"),
  keyJwk: text("key_jwk"),
  keyState: text("key_state"),
  keyStateAt: text("key_state_at"),
  firstSeen: text("first_seen").notNull(),
  lastHeardAt: text("last_heard_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.id] })]);

export const runnerRuns = sqliteTable("runner_runs", {
  orgId: text("org_id").notNull().default(""),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  runnerId: text("runner_id").notNull(),
  linkedAt: text("linked_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.sourceId, t.runId] }), index("runner_runs_runner").on(t.orgId, t.runnerId), index("runner_runs_run").on(t.sourceId, t.runId)]);

// The scorecard rows of one repository, as `loki report scorecard --send` sent them last (#1029, routes/company.ts). body: loki-ts metrics/scorecard.ts CardParts.
export const scorecards = sqliteTable("scorecards", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  body: text("body").notNull(),
  sentAt: text("sent_at").notNull(),
  sentBy: text("sent_by").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo] })]);

// ---- Two people steering one run (#1030, routes/steer.ts and server/answers.ts) ----
// Every answer a person gave to a run's question. state: given (the run was sent this one, or it waits beside another) | chosen | set_aside. Two given
// answers that differ hold the run until a person chooses one.
export const runAnswers = sqliteTable("run_answers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orgId: text("org_id"),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  questionSha256: text("question_sha256").notNull(),
  answer: text("answer").notNull(), // what was typed; empty for Let Loki decide
  decide: integer("decide").notNull().default(0),
  actor: text("actor").notNull(),
  createdAt: text("created_at").notNull(),
  state: text("state").notNull(),
  decidedBy: text("decided_by"),
  decidedAt: text("decided_at"),
}, (t) => [index("run_answers_run").on(t.sourceId, t.runId, t.questionSha256)]);
// A direction for a run on another machine: its runner takes it with its next heartbeat and puts it where the run reads directions.
export const runNotes = sqliteTable("run_notes", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  actor: text("actor").notNull(),
  body: text("body").notNull(), // the cleaned directive body
  sha256: text("sha256").notNull(),
  createdAt: text("created_at").notNull(),
  takenAt: text("taken_at"), // the runner put it where the run reads directions, or cannot (refused says why)
  refused: text("refused"),
}, (t) => [index("run_notes_run").on(t.sourceId, t.runId)]);

// Reviewed inventory bindings. Immutable generations allow a stale concurrent update to fail on either database.
export const knowledgeFactories = sqliteTable("knowledge_factories", {
  tenant: text("tenant").notNull(),
  listId: text("list_id").notNull(),
  generation: integer("generation").notNull(),
  revision: text("revision").notNull(),
  previousRevision: text("previous_revision"),
  reviewToken: text("review_token").notNull(),
  selection: text("selection").notNull(),
  name: text("name").notNull(),
  repoCount: integer("repo_count").notNull(),
  indexedSnapshot: text("indexed_snapshot"),
  yaml: text("yaml").notNull(),
  savedAt: text("saved_at").notNull(),
  savedBy: text("saved_by").notNull(),
}, (t) => [primaryKey({ columns: [t.tenant, t.listId, t.generation] })]);

// ---- The index service (#1027, routes/knowledge.ts and loki-ts/src/knowledge/pushes.ts). The newest commit a push event named for a connected repository.
// Until the index has read that commit, nothing known about the repository is served as current. state: waiting | indexing | done | failed.
export const knowledgePushes = sqliteTable("knowledge_pushes", {
  tenant: text("tenant").notNull(),
  sourceId: text("source_id").notNull(),
  commitSha: text("commit_sha").notNull(),
  receivedAt: text("received_at").notNull(), // of the newest push
  state: text("state").notNull(),
  startedAt: text("started_at"),
  indexedAt: text("indexed_at"),
  note: text("note"),
}, (t) => [primaryKey({ columns: [t.tenant, t.sourceId] }), index("knowledge_pushes_state").on(t.state, t.receivedAt)]);

// ---- Safe at scale (13.3.0). A grant is leave a person gives one goal to take named actions on named repositories until a date or a count
// (routes/grants.ts); actions, repos and targets hold JSON arrays as text. run_trust is a person's mark that a run is not to be trusted (routes/trust.ts).
export const grants = sqliteTable("grants", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  goal: text("goal").notNull(),
  actions: text("actions").notNull(),
  repos: text("repos").notNull(),
  targets: text("targets").notNull(),
  until: text("until").notNull(),
  limitCount: integer("limit_count").notNull(),
  limitUsd: real("limit_usd"),
  usedCount: integer("used_count").notNull().default(0),
  usedUsd: real("used_usd").notNull().default(0),
  givenBy: text("given_by").notNull(),
  givenAt: text("given_at").notNull(),
  takenBackAt: text("taken_back_at"),
  takenBackBy: text("taken_back_by"),
}, (t) => [index("grants_goal").on(t.goal)]);
export const runTrust = sqliteTable("run_trust", {
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  orgId: text("org_id"),
  state: text("state").notNull(),
  why: text("why"),
  markedBy: text("marked_by").notNull(),
  markedAt: text("marked_at").notNull(),
}, (t) => [primaryKey({ columns: [t.sourceId, t.runId] })]);

// ---- Runtime store (13.4.0). The record of one run behind one contract (loki-ts/src/store): events by (run, seq), the late bodies a stale epoch sent,
// one lease per run (the token kept as sha256), timers and an inbox. stops is the fleet stop (routes/stop.ts): kind is run, goal, org or all.
export const storeEvents = sqliteTable("store_events", {
  run: text("run").notNull(),
  seq: integer("seq").notNull(),
  epoch: integer("epoch").notNull(),
  body: text("body").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [primaryKey({ columns: [t.run, t.seq] })]);
export const storeLate = sqliteTable("store_late", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  run: text("run").notNull(),
  seq: integer("seq").notNull(),
  epoch: integer("epoch").notNull(),
  body: text("body").notNull(),
  createdAt: text("created_at").notNull(),
});
export const storeLeases = sqliteTable("store_leases", {
  run: text("run").primaryKey(),
  orgId: text("org_id"),
  holder: text("holder"),
  tokenSha256: text("token_sha256"),
  epoch: integer("epoch").notNull().default(0),
  expiresAt: text("expires_at"),
});
export const storeTimers = sqliteTable("store_timers", {
  run: text("run").notNull(),
  name: text("name").notNull(),
  dueAt: text("due_at").notNull(),
}, (t) => [primaryKey({ columns: [t.run, t.name] })]);
export const storeInbox = sqliteTable("store_inbox", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  run: text("run").notNull(),
  sender: text("sender").notNull(),
  body: text("body").notNull(),
  createdAt: text("created_at").notNull(),
}, (t) => [index("store_inbox_run").on(t.run, t.id)]);
export const stops = sqliteTable("stops", {
  id: text("id").primaryKey(),
  kind: text("kind").notNull(),
  target: text("target").notNull(),
  orgId: text("org_id"),
  reason: text("reason"),
  stoppedBy: text("stopped_by").notNull(),
  stoppedAt: text("stopped_at").notNull(),
  reached: text("reached"),
  liftedAt: text("lifted_at"),
  liftedBy: text("lifted_by"),
}, (t) => [index("stops_open").on(t.kind, t.target, t.liftedAt)]);

// The newest comparison of the Hub's numbers with each other (GET /v1/montrics/check): how many differences and the report as the check wrote it.
export const montricsChecks = sqliteTable("montrics_checks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  checkedAt: text("checked_at").notNull(),
  differences: integer("differences").notNull(),
  body: text("body").notNull(),
});
// Whether an organisation's page may be split by person. No row: names are off.
export const montricsSettings = sqliteTable("montrics_settings", {
  orgId: text("org_id").primaryKey(),
  peopleNames: integer("people_names").notNull().default(0),
  setBy: text("set_by").notNull(),
  setAt: text("set_at").notNull(),
});

// One row per part shown in Settings, Connections (routes/connections.ts): when it last answered a Test and whether it was taken off, and by whom.
export const connections = sqliteTable("connections", {
  id: text("id").primaryKey(),
  lastAnsweredAt: text("last_answered_at"),
  lastAnswer: text("last_answer"),
  lastNote: text("last_note"),
  removedAt: text("removed_at"),
  removedBy: text("removed_by"),
  updatedAt: text("updated_at").notNull(),
});

// Recurring jobs (routes/lines.ts): a job file read from a repository, the version of it a person said yes to, and each time it fired. One firing per job and due time.
export const lines = sqliteTable("lines", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  repo: text("repo").notNull(),
  name: text("name").notNull(),
  file: text("file").notNull(),
  spec: text("spec").notNull(),
  specSha256: text("spec_sha256").notNull(),
  off: integer("off").notNull().default(0),
  offBy: text("off_by"),
  offAt: text("off_at"),
  approvedSha256: text("approved_sha256"),
  approvedBy: text("approved_by"),
  approvedAt: text("approved_at"),
  movedFrom: text("moved_from"),
  firstReadAt: text("first_read_at").notNull(),
  readAt: text("read_at").notNull(),
}, (t) => [uniqueIndex("lines_repo_name").on(t.repo, t.name)]);

export const lineFirings = sqliteTable("line_firings", {
  id: text("id").primaryKey(),
  lineId: text("line_id").notNull(),
  orgId: text("org_id"),
  dueAt: text("due_at").notNull(),
  firedAt: text("fired_at"),
  cause: text("cause").notNull(),
  by: text("by"),
  late: integer("late").notNull().default(0),
  state: text("state").notNull(),
  note: text("note"),
  itemId: text("item_id"),
  traceId: text("trace_id"),
  sourceId: text("source_id"),
  runId: text("run_id"),
}, (t) => [uniqueIndex("line_firings_once").on(t.lineId, t.dueAt)]);

// A person's choice of channels for notices (routes/connections.ts); [] in channels = tell me nowhere.
export const noticeChoices = sqliteTable("notice_choices", {
  orgId: text("org_id").notNull().default(""),
  person: text("person").notNull(),
  channels: text("channels").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.person] })]);

// Every try to tell a person about a question: one row per question, person and channel.
export const noticeRecord = sqliteTable("notice_record", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orgId: text("org_id").notNull().default(""),
  questionKey: text("question_key").notNull(),
  person: text("person").notNull(),
  channel: text("channel").notNull(),
  outcome: text("outcome").notNull(),
  note: text("note"),
  standIn: integer("stand_in").notNull().default(0),
  at: text("at").notNull(),
  sourceId: text("source_id"),
  runId: text("run_id"),
  traceId: text("trace_id"),
}, (t) => [uniqueIndex("notice_record_once").on(t.orgId, t.questionKey, t.person, t.channel)]);

// A person's say that Loki read a change wrongly (server/risk_reading.ts). It changes no label and no run.
export const riskCalls = sqliteTable("risk_calls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orgId: text("org_id"),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  kind: text("kind").notNull(),
  tier: text("tier").notNull(),
  said: text("said").notNull(),
  note: text("note"),
  actor: text("actor").notNull(),
  at: text("at").notNull(),
}, (t) => [uniqueIndex("risk_calls_once").on(t.sourceId, t.runId, t.actor)]);

// A problem an app's alerts name (routes/lines.ts, routes/ship.ts look-after): one row for each job and problem key, however often it fires.
export const appProblems = sqliteTable("app_problems", {
  id: text("id").primaryKey(),
  orgId: text("org_id"),
  lineId: text("line_id").notNull(),
  key: text("key").notNull(),
  title: text("title").notNull(),
  firstAt: text("first_at").notNull(),
  lastAt: text("last_at").notNull(),
  times: integer("times").notNull().default(1),
  firingId: text("firing_id"),
  liveAt: text("live_at"),
  countBefore: integer("count_before"),
  countAfter: integer("count_after"),
  sinceLive: integer("since_live").notNull().default(0),
  checkedAt: text("checked_at"),
  state: text("state").notNull().default("watching"),
  note: text("note"),
}, (t) => [uniqueIndex("app_problems_line_key").on(t.lineId, t.key)]);

// A person's yes that a stand-in model may take over on another host (routes/providers.ts); org_id is "" on a Hub with no organisations.
export const standInYes = sqliteTable("stand_in_yes", {
  orgId: text("org_id").notNull(),
  host: text("host").notNull(),
  saidBy: text("said_by").notNull(),
  saidAt: text("said_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.host] })]);

// A person's saved filters on one page (routes/views.ts). person is the actor key (user id, or "owner" for the Hub's own token); shared: 1 shows it to
// everyone in the same organisation. query is the page's filter state as JSON text, never a secret.
export const savedViews = sqliteTable("saved_views", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  person: text("person").notNull(),
  page: text("page").notNull(),
  name: text("name").notNull(),
  query: text("query").notNull(),
  shared: integer("shared").notNull().default(0),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, (t) => [uniqueIndex("saved_views_name").on(t.orgId, t.person, t.page, t.name)]);

// A person's density and theme (routes/views.ts).
export const personPrefs = sqliteTable("person_prefs", {
  orgId: text("org_id").notNull(),
  person: text("person").notNull(),
  density: text("density").notNull().default("comfortable"),
  theme: text("theme").notNull().default("system"),
  updatedAt: text("updated_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.person] })]);

// An invite link made in the Hub where there is no company sign-in (routes/sso.ts). Only the sha256 of the secret is kept. One use: used_at is set by the
// one update that wins. role is at or below the inviter's own, checked when it is made.
export const orgInvites = sqliteTable("org_invites", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  role: text("role").notNull(),
  invitedBy: text("invited_by").notNull(),
  createdAt: text("created_at").notNull(),
  expiresAt: text("expires_at").notNull(),
  secretSha256: text("secret_sha256").notNull(),
  usedAt: text("used_at"),
  usedBy: text("used_by"),
  revokedAt: text("revoked_at"),
  forUser: text("for_user"), // a sign-in link for an existing member; null for an invite
}, (t) => [index("org_invites_org").on(t.orgId)]);

// A browser of this machine signed in to the Hub (server/auth.ts lkb_). The browser keeps lkb_<id>.<secret> in its own storage; only the sha256 of the secret is
// kept here. how: link | allowed_tab | allowed_screen | moved | phone. local 1: valid from a loopback peer only. A revoked row is kept for the list.
export const hubBrowsers = sqliteTable("hub_browsers", {
  id: text("id").primaryKey(),
  secretSha256: text("secret_sha256").notNull(),
  label: text("label").notNull(),
  how: text("how").notNull(),
  local: integer("local").notNull().default(1),
  createdAt: text("created_at").notNull(),
  lastUsedAt: text("last_used_at"),
  revokedAt: text("revoked_at"),
});

// Known holes (routes/holes.ts). A finding is one hole of one package in one file of one repository, kept over time (loki-ts/src/supply/findings.ts owns its
// shape and its rules); lists are JSON text. group_key: the fix group it was last planned in; item_id: the queue item of a fix started for it; change_id: the
// change that fix became; last_scan_id: the scan that last judged it. Rows are never deleted by a scan: gone is a date.
export const holeFindings = sqliteTable("hole_findings", {
  key: text("key").primaryKey(),
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  file: text("file").notNull(),
  ecosystem: text("ecosystem").notNull(),
  name: text("name").notNull(),
  versions: text("versions").notNull(),
  holeGroup: text("hole_group").notNull(),
  ids: text("ids").notNull(),
  severity: text("severity").notNull(),
  firstSeverity: text("first_severity").notNull(),
  score: text("score"),
  fixed: text("fixed").notNull(),
  reach: text("reach").notNull(),
  reachAt: text("reach_at").notNull(),
  direct: integer("direct"),
  dev: integer("dev"),
  via: text("via").notNull(),
  exploited: text("exploited"),
  firstSeen: text("first_seen").notNull(),
  lastSeen: text("last_seen").notNull(),
  judged: integer("judged").notNull().default(1),
  goneAt: text("gone_at"),
  goneCommit: text("gone_commit"),
  back: integer("back").notNull().default(0),
  dueAt: text("due_at"),
  ruleSha: text("rule_sha"),
  groupKey: text("group_key"),
  itemId: text("item_id"),
  changeId: text("change_id"),
  lastScanId: text("last_scan_id"),
}, (t) => [index("hole_findings_org_repo").on(t.orgId, t.repo), index("hole_findings_change").on(t.changeId)]);

// One scan of one repository as the Hub stored it. failure_kind: null for a scan that answered; lasting (sign-in, setting, quota, blocked) or passing (network, time).
export const holeScans = sqliteTable("hole_scans", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  commitSha: text("commit_sha").notNull(),
  scanner: text("scanner").notNull(),
  scannerVersion: text("scanner_version").notNull(),
  sourceAt: text("source_at").notNull(),
  reads: text("reads").notNull(),
  versions: text("versions").notNull().default("{}"), // the answer's versions: what the scanner said of every candidate fix version, which plan() needs
  asked: integer("asked").notNull().default(0),
  withheld: integer("withheld").notNull().default(0),
  answerSha256: text("answer_sha256").notNull(),
  failureKind: text("failure_kind"),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [index("hole_scans_org_repo").on(t.orgId, t.repo, t.at)]);

// A person's decision about one finding. Rows are only added; the newest of a finding counts, and a withdraw ends the one before it.
export const holeDecisions = sqliteTable("hole_decisions", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  findingKey: text("finding_key").notNull(),
  kind: text("kind").notNull(),
  reason: text("reason"),
  until: text("until"),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [index("hole_decisions_finding").on(t.orgId, t.findingKey, t.at)]);

// An organisation's rule for holes (fix-by days and the rest). Rows are only added; the newest counts; sha256 is findings.ts ruleSha.
export const holeRules = sqliteTable("hole_rules", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  rule: text("rule").notNull(),
  sha256: text("sha256").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [index("hole_rules_org").on(t.orgId, t.at)]);

// ---- The next ten (drizzle/0042_next_ten.sql). The feature routes read and write these with raw SQL; the definitions keep the schema whole.
export const orgSwitches = sqliteTable("org_switches", {
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  state: text("state").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.name] })]);
export const orgReady = sqliteTable("org_ready", {
  orgId: text("org_id").notNull(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  commitSha: text("commit_sha"),
  state: text("state").notNull(),
  firstError: text("first_error"),
  buildCmd: text("build_cmd"),
  testCmd: text("test_cmd"),
  recipe: text("recipe"),
  scanId: text("scan_id").notNull(),
  at: text("at").notNull(),
  missingSecret: text("missing_secret"),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo] })]);
export const chatPeople = sqliteTable("chat_people", {
  orgId: text("org_id").notNull(),
  adapter: text("adapter").notNull(),
  chatUser: text("chat_user").notNull(),
  person: text("person").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.adapter, t.chatUser] })]);
export const chatLines = sqliteTable("chat_lines", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  adapter: text("adapter").notNull(),
  channel: text("channel").notNull(),
  thread: text("thread").notNull(),
  chatUser: text("chat_user").notNull(),
  person: text("person"),
  kind: text("kind").notNull(),
  text: text("text").notNull(),
  work: text("work"),
  itemId: text("item_id"),
  traceId: text("trace_id").notNull(),
  at: text("at").notNull(),
}, (t) => [index("chat_lines_thread").on(t.orgId, t.thread), index("chat_lines_work").on(t.work)]);
export const playbooks = sqliteTable("playbooks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  body: text("body").notNull(),
  fromRun: text("from_run"),
  by: text("by").notNull(),
  shared: integer("shared").notNull().default(1),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
}, (t) => [uniqueIndex("playbooks_name").on(t.orgId, t.name)]);
export const scanFindings = sqliteTable("scan_findings", {
  key: text("key").primaryKey(),
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  tool: text("tool").notNull(),
  rule: text("rule").notNull(),
  file: text("file").notNull(),
  line: integer("line"),
  severity: text("severity").notNull(),
  text: text("text").notNull(),
  state: text("state").notNull(),
  firstSeen: text("first_seen").notNull(),
  lastSeen: text("last_seen").notNull(),
  importId: text("import_id").notNull(),
  itemId: text("item_id"),
  by: text("by"),
}, (t) => [index("scan_findings_org_repo").on(t.orgId, t.repo)]);
export const toolServers = sqliteTable("tool_servers", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  keyRef: text("key_ref"),
  addedBy: text("added_by").notNull(),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
  lastTest: text("last_test"),
  realAt: text("real_at"),
  catalog: text("catalog"),
  fields: text("fields"),
  writes: integer("writes").notNull().default(0),
  state: text("state"),
  uses: text("uses"),
}, (t) => [uniqueIndex("tool_servers_name").on(t.orgId, t.name)]);
export const toolRules = sqliteTable("tool_rules", {
  serverId: text("server_id").notNull(),
  tool: text("tool").notNull(),
  rule: text("rule").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  seen: text("seen"),
}, (t) => [primaryKey({ columns: [t.serverId, t.tool] })]);
/** The sealed token of one connection (db/tool_tokens.ts). version: a write that names the one it read loses to a newer one. */
export const toolTokens = sqliteTable("tool_tokens", {
  orgId: text("org_id").notNull(),
  serverId: text("server_id").notNull(),
  sealed: text("sealed").notNull(),
  expiresAt: text("expires_at"),
  version: integer("version").notNull().default(0),
  updatedAt: text("updated_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.serverId] })]);
/** A sign-in to an outside tool that has not come back yet: the state is kept as its sha256, what it needs on return is sealed. */
export const toolSignIns = sqliteTable("tool_sign_ins", {
  stateHash: text("state_hash").primaryKey(),
  orgId: text("org_id").notNull(),
  serverId: text("server_id").notNull(),
  by: text("by").notNull(),
  sealed: text("sealed").notNull(),
  at: text("at").notNull(),
});
export const toolItems = sqliteTable("tool_items", {
  orgId: text("org_id").notNull(),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  serverId: text("server_id").notNull(),
  link: text("link").notNull(),
  at: text("at").notNull(),
  notedAt: text("noted_at"),
}, (t) => [primaryKey({ columns: [t.orgId, t.sourceId, t.runId, t.serverId, t.link] })]);
export const toolCalls = sqliteTable("tool_calls", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  serverId: text("server_id").notNull(),
  tool: text("tool").notNull(),
  outcome: text("outcome").notNull(),
  ms: integer("ms"),
  sourceId: text("source_id"),
  runId: text("run_id"),
  session: text("session"),
  work: text("work"),
  goal: text("goal"),
  traceId: text("trace_id").notNull(),
  at: text("at").notNull(),
}, (t) => [index("tool_calls_run").on(t.runId)]);
export const toolResults = sqliteTable("tool_results", {
  callId: text("call_id").primaryKey(),
  orgId: text("org_id").notNull(),
  text: text("text").notNull(),
  at: text("at").notNull(),
});
export const toolStatusReads = sqliteTable("tool_status_reads", {
  serverId: text("server_id").notNull(),
  tool: text("tool").notNull(),
  statusTool: text("status_tool").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.serverId, t.tool] })]);
export const signals = sqliteTable("signals", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  source: text("source").notNull(),
  customer: text("customer"),
  text: text("text").notNull(),
  count: integer("count").notNull(),
  proposalId: text("proposal_id").notNull(),
  standIn: integer("stand_in").notNull(),
  at: text("at").notNull(),
  kind: text("kind"),
  key: text("key"),
  release: text("release"),
  state: text("state"),
  measure: text("measure"),
  lastAt: text("last_at"),
}, (t) => [index("signals_proposal").on(t.proposalId), index("signals_org_key").on(t.orgId, t.key)]);
export const proposals = sqliteTable("proposals", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  repo: text("repo"),
  title: text("title").notNull(),
  why: text("why").notNull(),
  state: text("state").notNull(),
  decidedBy: text("decided_by"),
  decidedAt: text("decided_at"),
  itemId: text("item_id"),
  at: text("at").notNull(),
  updatedAt: text("updated_at").notNull(),
  kind: text("kind"),
  cause: text("cause"),
  wellAt: text("well_at"),
  wellSay: text("well_say"),
}, (t) => [index("proposals_org_state").on(t.orgId, t.state)]);
export const looks = sqliteTable("looks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  kind: text("kind").notNull(),
  ref: text("ref").notNull(),
  repo: text("repo").notNull(),
  commitSha: text("commit_sha").notNull(),
  state: text("state").notNull(),
  answer: text("answer"),
  why: text("why"),
  usd: real("usd"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  endedAt: text("ended_at"),
  /** The reader's process on the machine of the Hub that started it. */
  pid: integer("pid"),
}, (t) => [index("looks_row").on(t.orgId, t.kind, t.ref), uniqueIndex("looks_running").on(t.orgId, t.kind, t.ref).where(sql`${t.state} = 'running'`)]);
export const proofAsks = sqliteTable("proof_asks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  state: text("state").notNull(),
  whereAt: text("where_at").notNull(),
  by: text("by").notNull(),
  askedAt: text("asked_at").notNull(),
  pid: integer("pid"),
  endedAt: text("ended_at"),
  note: text("note"),
}, (t) => [uniqueIndex("proof_asks_open").on(t.sourceId, t.runId).where(sql`${t.state} in ('waiting', 'running')`)]);
export const assessments = sqliteTable("assessments", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  commitSha: text("commit_sha").notNull(),
  body: text("body").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo] })]);
export const bookSections = sqliteTable("book_sections", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  id: text("id").notNull(),
  title: text("title").notNull(),
  text: text("text").notNull(),
  sources: text("sources").notNull(),
  commitSha: text("commit_sha"),
  madeAt: text("made_at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.id] })]);
export const bookEdits = sqliteTable("book_edits", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  section: text("section").notNull(),
  text: text("text").notNull(),
  state: text("state").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  itemId: text("item_id"),
});
export const a2aTasks = sqliteTable("a2a_tasks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  contextId: text("context_id"),
  caller: text("caller").notNull(),
  text: text("text").notNull(),
  repo: text("repo"),
  state: text("state").notNull(),
  quote: text("quote"),
  itemId: text("item_id"),
  result: text("result"),
  traceId: text("trace_id").notNull(),
  at: text("at").notNull(),
  updatedAt: text("updated_at").notNull(),
});
// ---- Doors to outside systems and the scan state (drizzle/0043_no_limits.sql), read and written with raw SQL as above.
export const chatDoors = sqliteTable("chat_doors", {
  orgId: text("org_id").notNull(),
  adapter: text("adapter").notNull(),
  mode: text("mode").notNull(),
  signingRef: text("signing_ref"),
  tokenRef: text("token_ref"),
  appTokenRef: text("app_token_ref"),
  botName: text("bot_name"),
  botId: text("bot_id"),
  lastTest: text("last_test"),
  realAt: text("real_at"),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.adapter] })]);
export const chatSeen = sqliteTable("chat_seen", {
  orgId: text("org_id").notNull(),
  adapter: text("adapter").notNull(),
  eventId: text("event_id").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.adapter, t.eventId] })]);
export const signalSources = sqliteTable("signal_sources", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  kind: text("kind").notNull(),
  name: text("name").notNull(),
  secretRef: text("secret_ref"),
  repo: text("repo"),
  label: text("label"),
  lastTest: text("last_test"),
  realAt: text("real_at"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
  rule: text("rule"),
  lastAt: text("last_at"),
}, (t) => [uniqueIndex("signal_sources_name").on(t.orgId, t.name)]);
export const a2aCallers = sqliteTable("a2a_callers", {
  orgId: text("org_id").notNull(),
  caller: text("caller").notNull(),
  limitUsd: text("limit_usd").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
}, (t) => [primaryKey({ columns: [t.orgId, t.caller] })]);
export const a2aPushes = sqliteTable("a2a_pushes", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  taskId: text("task_id").notNull(),
  url: text("url").notNull(),
  tokenRef: text("token_ref"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  lastSent: text("last_sent"),
  lastResult: text("last_result"),
}, (t) => [index("a2a_pushes_task").on(t.taskId)]);
export const orgScans = sqliteTable("org_scans", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  owner: text("owner").notNull(),
  repo: text("repo").notNull(),
  state: text("state").notNull(),
  step: text("step"),
  pid: integer("pid"),
  startedAt: text("started_at").notNull(),
  endedAt: text("ended_at"),
  note: text("note"),
}, (t) => [index("org_scans_owner").on(t.orgId, t.owner)]);
export const savedEnvs = sqliteTable("saved_envs", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  commitSha: text("commit_sha").notNull(),
  ref: text("ref").notNull(),
  store: text("store").notNull(),
  sizeBytes: integer("size_bytes"),
  state: text("state").notNull(),
  note: text("note"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  lastStartMs: integer("last_start_ms"),
  lastUsedAt: text("last_used_at"),
  fellBack: integer("fell_back").notNull().default(0),
  lastRun: text("last_run"),
  keptBy: text("kept_by"),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo] })]);
export const footprints = sqliteTable("footprints", {
  orgId: text("org_id").notNull(),
  itemId: text("item_id").notNull(),
  repo: text("repo").notNull(),
  files: text("files").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.itemId] }), index("footprints_repo").on(t.orgId, t.repo)]);
export const backlogSort = sqliteTable("backlog_sort", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  issue: text("issue").notNull(),
  title: text("title").notNull(),
  grp: text("grp").notNull(),
  reason: text("reason").notNull(),
  question: text("question"),
  sameAs: text("same_as"),
  expected: text("expected"),
  sweepId: text("sweep_id").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.issue] })]);
export const previews = sqliteTable("previews", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  work: text("work"),
  repo: text("repo").notNull(),
  address: text("address").notNull(),
  state: text("state").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  why: text("why"),
  data: text("data"),
  commitSha: text("commit_sha"),
  pid: integer("pid"),
  endedAt: text("ended_at"),
}, (t) => [index("previews_work").on(t.orgId, t.work)]);
export const previewPoints = sqliteTable("preview_points", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  previewId: text("preview_id").notNull(),
  route: text("route").notNull(),
  element: text("element").notNull(),
  text: text("text").notNull(),
  area: text("area"),
  by: text("by").notNull(),
  state: text("state").notNull(),
  itemId: text("item_id"),
  traceId: text("trace_id").notNull(),
  at: text("at").notNull(),
}, (t) => [index("preview_points_preview").on(t.orgId, t.previewId)]);
export const estateRows = sqliteTable("estate_rows", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  key: text("key").notNull(),
  value: text("value").notNull(),
  evidence: text("evidence").notNull(),
  scanId: text("scan_id").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.key] })]);
export const standingRules = sqliteTable("standing_rules", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  kind: text("kind").notNull(),
  key: text("key").notNull(),
  version: text("version").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
});
export const teamPools = sqliteTable("team_pools", {
  orgId: text("org_id").notNull(),
  team: text("team").notNull(),
  usd: integer("usd").notNull(),
  owner: text("owner").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.team] })]);
export const numberSources = sqliteTable("number_sources", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  keyRef: text("key_ref"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  removedAt: text("removed_at"),
  lastTest: text("last_test"),
}, (t) => [uniqueIndex("number_sources_name").on(t.orgId, t.name)]);
export const watchedNumbers = sqliteTable("watched_numbers", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  sourceId: text("source_id").notNull(),
  repo: text("repo"),
  work: text("work"),
  proposalId: text("proposal_id"),
  query: text("query").notNull(),
  windowMin: integer("window_min").notNull(),
  liveAt: text("live_at"),
  beforeValue: text("before_value"),
  afterValue: text("after_value"),
  state: text("state").notNull(),
  note: text("note"),
  by: text("by").notNull(),
  traceId: text("trace_id").notNull(),
  at: text("at").notNull(),
  everyChange: integer("every_change").notNull().default(0),
}, (t) => [index("watched_numbers_repo").on(t.orgId, t.repo)]);
export const eventsOut = sqliteTable("events_out", {
  orgId: text("org_id").primaryKey(),
  address: text("address").notNull(),
  secretRef: text("secret_ref"),
  by: text("by").notNull(),
  at: text("at").notNull(),
  lastTest: text("last_test"),
  cursorAt: text("cursor_at"),
});
export const eventsSent = sqliteTable("events_sent", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  type: text("type").notNull(),
  subject: text("subject").notNull(),
  state: text("state").notNull(),
  note: text("note"),
  at: text("at").notNull(),
  tries: integer("tries").notNull().default(1),
  nextTryAt: text("next_try_at"),
  stopped: integer("stopped").notNull().default(0),
}, (t) => [index("events_sent_at").on(t.orgId, t.at)]);
export const edgeMoves = sqliteTable("edge_moves", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  id: text("id").notNull(),
  cases: integer("cases").notNull(),
  same: integer("same").notNull(),
  differ: integer("differ").notNull(),
  firstDiff: text("first_diff"),
  oldAddress: text("old_address").notNull(),
  newAddress: text("new_address").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.id] })]);
export const talkThreads = sqliteTable("talk_threads", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  person: text("person").notNull(),
  title: text("title").notNull(),
  work: text("work"),
  at: text("at").notNull(),
  lastAt: text("last_at").notNull(),
}, (t) => [index("talk_threads_person").on(t.orgId, t.person)]);
export const talkLines = sqliteTable("talk_lines", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  threadId: text("thread_id").notNull(),
  by: text("by").notNull(),
  text: text("text").notNull(),
  waits: text("waits"),
  itemId: text("item_id"),
  at: text("at").notNull(),
}, (t) => [index("talk_lines_thread").on(t.orgId, t.threadId)]);
export const pushSubs = sqliteTable("push_subs", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  person: text("person").notNull(),
  endpoint: text("endpoint").notNull(),
  label: text("label").notNull(),
  at: text("at").notNull(),
  lastOkAt: text("last_ok_at"),
  lastError: text("last_error"),
  ends: integer("ends").notNull().default(0), // 1: also told when work this person started ends
}, (t) => [index("push_subs_person").on(t.orgId, t.person)]);
export const pushSent = sqliteTable("push_sent", {
  orgId: text("org_id").notNull(),
  person: text("person").notNull(),
  needId: text("need_id").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.person, t.needId] })]);
export const backlogTake = sqliteTable("backlog_take", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  perDay: integer("per_day").notNull(),
  groups: text("groups").notNull(),
  onNow: integer("on_now").notNull().default(1),
  by: text("by").notNull(),
  at: text("at").notNull(),
  lastDay: text("last_day"),
  takenToday: integer("taken_today").notNull().default(0),
  lastSay: text("last_say"),
  answerComments: integer("answer_comments").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo] })]);
/** The words on a pull request that already started work, so the same words never start twice. */
export const commentActs = sqliteTable("comment_acts", {
  orgId: text("org_id").notNull(),
  prUrl: text("pr_url").notNull(),
  wordsSha: text("words_sha").notNull(),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.prUrl, t.wordsSha] })]);
export const estateStarts = sqliteTable("estate_starts", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  ruleId: text("rule_id").notNull(),
  wideId: text("wide_id"),
  repos: text("repos").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  state: text("state").notNull(),
  note: text("note"),
}, (t) => [index("estate_starts_rule").on(t.orgId, t.ruleId)]);
export const changeUpdates = sqliteTable("change_updates", {
  orgId: text("org_id").notNull(),
  changeId: text("change_id").notNull(),
  base: text("base").notNull(),
  at: text("at").notNull(),
  result: text("result").notNull(),
  note: text("note"),
  head: text("head"), // the head Loki pushed, and the head it was made from
  was: text("was"),
}, (t) => [primaryKey({ columns: [t.orgId, t.changeId, t.base] })]);
export const stations = sqliteTable("stations", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  name: text("name").notNull(),
  address: text("address").notNull(),
  secretRef: text("secret_ref"),
  state: text("state").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  lastTest: text("last_test"),
  lastTestOk: integer("last_test_ok"),
}, (t) => [index("stations_org").on(t.orgId)]);
export const stationAsks = sqliteTable("station_asks", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  stationId: text("station_id").notNull(),
  changeId: text("change_id").notNull(),
  head: text("head").notNull(),
  state: text("state").notNull(),
  note: text("note"),
  askedAt: text("asked_at").notNull(),
  answeredAt: text("answered_at"),
  liftedBy: text("lifted_by"),
  traceId: text("trace_id"),
}, (t) => [index("station_asks_change").on(t.orgId, t.changeId)]);
export const backups = sqliteTable("backups", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  file: text("file").notNull(),
  sizeBytes: integer("size_bytes"),
  withKeys: integer("with_keys").notNull().default(0),
  sha256: text("sha256").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
});
export const switchSetups = sqliteTable("switch_setups", {
  id: text("id").primaryKey(),
  orgId: text("org_id").notNull(),
  profile: text("profile").notNull(),
  names: text("names").notNull(),
  before: text("before").notNull(),
  by: text("by").notNull(),
  at: text("at").notNull(),
  undoneAt: text("undone_at"),
}, (t) => [index("switch_setups_org").on(t.orgId)]);
export const issueAnswers = sqliteTable("issue_answers", {
  orgId: text("org_id").notNull(),
  sourceId: text("source_id").notNull(),
  runId: text("run_id").notNull(),
  issue: text("issue").notNull(),
  commentId: text("comment_id").notNull(),
  commentUrl: text("comment_url"),
  byLogin: text("by_login").notNull(),
  askedAt: text("asked_at"),
  at: text("at").notNull(),
  used: integer("used").notNull().default(1),
}, (t) => [primaryKey({ columns: [t.orgId, t.sourceId, t.runId] })]);
export const learnLooks = sqliteTable("learn_looks", {
  orgId: text("org_id").notNull(),
  repo: text("repo").notNull(),
  pr: integer("pr").notNull(),
  state: text("state").notNull(),
  added: integer("added").notNull().default(0),
  note: text("note"),
  at: text("at").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.pr] })]);

// The one target of an organisation and what was measured when it was set (routes/targets.ts).
export const targets = sqliteTable("targets", {
  orgId: text("org_id").primaryKey().notNull(),
  speed: text("speed").notNull(),
  goalMs: integer("goal_ms").notNull(),
  baseMs: integer("base_ms"),
  baseN: integer("base_n").notNull().default(0),
  baseBack: integer("base_back").notNull().default(0),
  baseSettled: integer("base_settled").notNull().default(0),
  by: text("by").notNull(),
  at: text("at").notNull(),
});
// The packages of a repository's scans, for version drift (server/drift_facts.ts).
export const holePackages = sqliteTable("hole_packages", {
  orgId: text("org_id").notNull(), repo: text("repo").notNull(), ecosystem: text("ecosystem").notNull(), name: text("name").notNull(),
  version: text("version").notNull(), file: text("file").notNull(), firstSeen: text("first_seen").notNull(), scanId: text("scan_id").notNull(),
}, (t) => [primaryKey({ columns: [t.orgId, t.repo, t.file, t.ecosystem, t.name, t.version] })]);
// A limit a person set on the cost of one accepted change. No row: no limit.
export const costLimits = sqliteTable("cost_limits", { orgId: text("org_id").primaryKey(), usd: real("usd").notNull(), by: text("by").notNull(), at: text("at").notNull() });
