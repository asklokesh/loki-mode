// The one typed command registry. Help, completions, did-you-mean and the
// docs/CLI-INVENTORY.md inventory are all generated from this tree (FC-18).
// Guard: tests/min/cli-entrypoints.sh (exactly 11 visible commands, no duplicate
// names, front page and completions equal to this registry).
//
// Classes (one verdict per top-level entry, see docs/CLI-INVENTORY.md):
//   KEEP     the core commands, shown in `loki help all` and completions.
//   HIDE     keeps working, never shown in help or completions (machine consumers,
//            CI, dev and enterprise ops); listed under "Integration and maintenance"
//            in `loki help all`.
//   FOLD     the behavior moves into the command named in `migrate`; the old name
//            stays a hidden alias that runs unchanged; listed under "Renamed".
//   REMOVED  no dependent found; `migrate` is the replacement sentence for the
//            removal message. bin/loki exits 2 with it (table _loki_removed_suffix,
//            compared to this class by tests/min/cli-entrypoints.sh). A command with a live
//            caller (chat slash commands, doctor hints, tests) stays FOLD until
//            that caller moves.
// `migrate` holds a command for FOLD ("loki status") and a sentence for REMOVED
// ("Use: loki status").

import { IMAGE_PROVIDERS, VALID_PROVIDERS } from "../runner/types"; // no .ts: the Hub page reads this file too, and its compiler refuses the ending

export type CmdClass = "KEEP" | "HIDE" | "FOLD" | "REMOVED";
export type DynKind = "providers" | "models" | "branches" | "runs" | "issues" | "workspaces";
export type ValueType = "bool" | "enum" | "string" | "int" | "path" | "dynamic";

export interface FlagSpec {
  name: string; // "--provider"
  short?: string; // "-p"
  type: ValueType;
  values?: readonly string[]; // enum
  dynamic?: DynKind; // dynamic
  placeholder?: string; // string/int hint, e.g. "<usd>"
  desc: string;
  excludes?: readonly string[]; // mutually exclusive flag names
  evidence?: Evidence; // unset: code only (see evidenceOf)
}

/** One setting a person can set. The settings page, `loki config schema` and doctor's advice are generated from a list of these, and a name code reads that
 *  has no row (or a row nothing reads) fails a leg. */
export interface SettingSpec {
  name: string; // "LOKI_BUDGET_LIMIT"
  config?: string; // the loki.yaml key, "budgets.per_run"
  flag?: string; // the `loki start` flag that sets it, "--max-cost"
  type: ValueType;
  values?: readonly string[]; // enum
  unset: string; // what happens when it is not set, in plain words
  desc: string;
  group: "run" | "spend" | "safety" | "models" | "hub" | "support"; // the section of the page
  in_receipt?: boolean; // it can change what a label means, so the receipt records its value
}

export interface PositionalSpec {
  name: string;
  type: "string" | "path" | "dynamic" | "enum";
  dynamic?: DynKind;
  values?: readonly string[];
}

export interface CmdSpec {
  name: string;
  aliases?: readonly string[];
  desc: string;
  example?: string;
  cls?: CmdClass; // top level: required; nested: inherits from parent
  reason?: string;
  migrate?: string; // FOLD: the replacement command; REMOVED: the replacement sentence
  where?: "bash" | "bun" | "both"; // top level only
  hidden?: boolean;
  flags?: readonly FlagSpec[];
  positionals?: readonly PositionalSpec[];
  subcommands?: readonly CmdSpec[];
  reference?: string; // Guide path relative to the generated CLI reference.
  evidence?: Evidence; // unset: code only (see evidenceOf)
}

// Evidence (#777): what shows that a command, flag, Hub part or documented feature works.
//   real-run   seen working on a real run on a real repository.
//   suite      a passing leg, named in a finished test-suite log, on a release tree (the tree is in the basis).
//   code-only  neither: the code exists, nothing has shown it working. Unknown is code-only, never more.
// Help carries no evidence commentary: the Hub page "What is real today" reads FEATURES below, and docs/CLI-INVENTORY.md shows each command's evidence.
export type EvidenceClass = "real-run" | "suite" | "code-only";
export interface Evidence { cls: EvidenceClass; basis: string }
export const EVIDENCE_WORD: Record<EvidenceClass, string> = { "real-run": "real run", suite: "test suite", "code-only": "code only" };
export const EXPERIMENTAL_HEADING = "Experimental (not yet proven on a real run)";

/** Shared by deploy help and Hub confirmations. A rollback can change a build and its migrations, never recall external actions. */
export const ROLLBACK_ACTION = "Try to restore the previous healthy build, then reverse any migrations Loki applied";
export const ROLLBACK_LIMITS = "Check for later writes and queued jobs. This cannot undo actions already sent.";
export const rollbackPrompt = (subject = "the app", build = "the previous healthy build"): string =>
  `Try to move ${subject} back to ${build}, then reverse any migrations Loki applied. ${ROLLBACK_LIMITS}`;
const NO_EVIDENCE: Evidence = { cls: "code-only", basis: "no real run and no finished suite log shows it" };
const realRun = (basis: string): Evidence => ({ cls: "real-run", basis });
const suite = (basis: string): Evidence => ({ cls: "suite", basis });
const codeOnly = (basis: string): Evidence => ({ cls: "code-only", basis });
/** The evidence for a command or flag; code-only when none is recorded. */
export function evidenceOf(x: Pick<CmdSpec, "evidence"> | Pick<FlagSpec, "evidence">): Evidence {
  return x.evidence ?? NO_EVIDENCE;
}

export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  { name: "--help", short: "-h", type: "bool", desc: "Show help for this command" },
];

const bool = (name: string, desc: string, excludes?: string[]): FlagSpec => ({ name, type: "bool", desc, ...(excludes ? { excludes } : {}) });
const json = bool("--json", "Machine-readable JSON output");
const str = (name: string, placeholder: string, desc: string): FlagSpec => ({ name, type: "string", placeholder, desc });
const workerIdentityPins = [str("--expect-token-id", "<id>", "Pin the 12-character worker token ID"),
  str("--expect-org", "<org>", "Pin the worker's organization"), str("--expect-region", "<region>", "Pin the worker's enrolled region")];
const dyn = (name: string, dynamic: DynKind, desc: string): FlagSpec => ({ name, type: "dynamic", dynamic, desc });
const sub = (name: string, desc: string, extra: Partial<CmdSpec> = {}): CmdSpec => ({ name, desc, ...extra });
const FLEET_STOP_FLAGS: FlagSpec[] = [
  { ...bool("--fleet", "Stop at the Hub too: every runner and box in scope (with --all, --org or --run)"), evidence: codeOnly("a stand-in Hub and stand-in box driver only") },
  { ...str("--org", "<id>", "With --fleet: stop one organisation's runners"), evidence: codeOnly("a stand-in Hub only") },
  { ...str("--run", "<id>", "With --fleet: stop one run"), evidence: codeOnly("a stand-in Hub only") },
  { ...str("--reason", "<text>", "Why, kept in the stop record"), evidence: codeOnly("a stand-in Hub only") },
  { ...str("--lift", "<stop id>", "With --fleet: lift a stop (a person only)"), evidence: codeOnly("a stand-in Hub only") },
  str("--goal", "<program id>", "Stop one goal: its record here, and with --fleet its runners at the Hub"),
];
const AWAY_FLAGS: FlagSpec[] = [
  { ...bool("--away", "Reach this Hub from outside your network through a program you choose; --away off ends it"), evidence: codeOnly("not run") },
  { ...str("--through", "<command>", "With --away: the command that carries the Hub out, with {port} where the port goes"), evidence: codeOnly("not run") },
  { ...str("--address", "<url>", "With --away: the https address people will use"), evidence: codeOnly("not run") },
];
const port: FlagSpec = { name: "--port", type: "int", placeholder: "<port>", desc: "Port" };
const dbFlag: FlagSpec = { name: "--db", type: "path", desc: "Database path" };
const noWait = bool("--no-wait", "Return as soon as it has started what it can");
const widePlan: FlagSpec[] = [str("--pilot-count", "<n>", "How many to try first (3)"), str("--wave-size", "<n|auto>", "How many in each wave after that"), str("--at-once", "<n>", "How many runs at once (3)"),
  bool("--ask-each-wave", "Wait for me before each wave"), bool("--no-draft", "Open pull requests ready for review, not as drafts"),
  str("--stop-at", "<usd>", "Stop starting runs at this amount (empty: no limit)"), str("--per-owner", "<n>", "At most this many open pull requests for one owner (empty: no limit)")];
const fromSource: FlagSpec = { name: "--from-source", type: "bool", desc: "From a source checkout: act on this machine's Hub even when it belongs to another installed Loki" };
const runId: PositionalSpec = { name: "id", type: "dynamic", dynamic: "runs" };

function cmd(name: string, cls: CmdClass, where: "bash" | "bun" | "both", desc: string, reason: string, extra: Partial<CmdSpec> = {}): CmdSpec {
  return { name, cls, where, desc, reason, ...extra };
}

const LABEL_VERSION_FLAG: FlagSpec = { name: "--label-version", type: "enum", values: ["2"], desc: "Measure a finished run by label definition version 2 and change no label (docs/PROOF-PASSPORT.md)", evidence: codeOnly("written with legs on played writer sessions; no real blind test writer has been measured") };
const ISSUES_RUN_SUITE = suite("cli-entrypoints, stub provider, on the code after 13.12.1: N issues listed, K in flight");
const startFlags: FlagSpec[] = [
  dyn("--provider", "providers", "AI provider"),
  { name: "--label", type: "string", placeholder: "<label>", desc: "With owner/repo: run every open issue carrying the label", evidence: ISSUES_RUN_SUITE },
  { name: "--limit", type: "int", placeholder: "<n>", desc: "With --label: at most N issues", evidence: ISSUES_RUN_SUITE },
  { name: "--parallel", type: "int", placeholder: "<k>", desc: "With --label or several issue refs: K issues at once", evidence: ISSUES_RUN_SUITE },
  { ...str("--host", "<host>", "The issue is on your own GitHub Enterprise Server at this host name (also GH_HOST)"), evidence: codeOnly("#996: a stand-in gh and local git only; not run on a real server yet") },
  str("--answer", "<text>", "Answer a BLOCKED run; it continues under the same run id"),
  str("--workspace", "<name>", "Run a loki.yaml workspace (multi-repo) for the brief"),
  bool("--deploy", "After a VERIFIED run, deploy through the gated loki deploy --execute"),
  str("--health-url", "<url>", "With --deploy: probe this URL after the deploy"),
  bool("--auto-rollback", "With --deploy: roll back automatically when the health probe fails"),
  bool("--detach", "Run in the background"),
  bool("--github", "With --deploy: run loki github publish after a good deploy (refused without --deploy)"),
  bool("--allow-unpinned-agent", "Run on an agent program other than the version and checksum Loki was tested with; the statement then says unpinned agent (also LOKI_ALLOW_UNPINNED_AGENT=1)"),
  { ...bool("--fresh", "Skip the offer to resume an interrupted or cancelled run (also LOKI_NO_RESUME=1); on an issue with an open Loki draft, start over instead of continuing it"), evidence: realRun("11.216.1: a fresh start on an issue with an open draft opened a new pull request that names the one it replaces") },
  { ...bool("--no-follow", "End when the run ends; a start at a terminal otherwise follows the GitHub pull request it opened until it is merged or closed, for up to 7 days (also pr.follow: false in loki.yaml)"), evidence: codeOnly("new; shown with a stand-in watch, no real pull request has been followed") },
  { ...bool("--program", "Deliver a goal too large for one run: its lines are frozen, a product plan and a technical plan are written and shown to you once (LOKI_CONFIRM=1: the build waits for you), and it is built as work orders, each its own run, landed on a goal branch, every line shown again on the final tree; one order at a time unless --parallel N (or LOKI_EPIC_PARALLEL) asks for more (a bare loki start continues an open goal; --fresh --program starts a new one; loki status shows its ledger)"), evidence: codeOnly("#964 to #968, #827: legs with stub sessions and real-engine runs on the stub; no goal has finished with a real model") },
  { ...str("--repo", "<dir>", "Experimental. With --program, repeatable: another repository the program may change, given as a checkout folder on this machine (not a linked worktree); the repositories of the loki.yaml workspace this checkout is in are known without it. Each repository gets its own program branch, integration and pull request; a part names the repository it changes, and a name Loki cannot find becomes a question the program waits on (answer: loki answer --text \"repo <name>: <folder>\")"), evidence: codeOnly("fleet lane 10 (#828): legs MPR4 to MPR7 on stub parts with two local repositories and bare origins; no real-engine or real-model multi-repository run measured") },
  { ...str("--source", "<file>", "With --program, repeatable: a research note, feedback export or prototype file in this folder that the goal is planned from. It is read as data, never as instructions, hashed and quoted with line numbers; a file that is not read is named with the reason"), evidence: codeOnly("not run") },
  { ...bool("--hub", "Experimental. With --program: every part runs on a Hub worker (loki queue work) instead of this machine; this machine still merges, re-checks and labels the parts, and counts a part only under a key loki.yaml lists or the Hub owner trusts (loki control runners). Refused at start when no Hub work queue answers or the checkout has no origin a worker can fetch"), evidence: codeOnly("fleet lane 5 (#828): legs RP1 to RP9 on an in-process Hub, a local bare origin and stand-in workers with stub runs; no real-engine or cross-machine run measured") },
  { ...bool("--split", "Build a text task the intake judge reads as several independent deliverables as ordered parts, each with its own promise lines, verify and receipt (also LOKI_TEXT_SPLIT=1; off by default)"), evidence: codeOnly("#815: written with legs on an injected judge and split; no real split run measured, and the one measured issue split did worse than the whole run") },
  str("--max-cost", "<usd>", "Cost cap of the run in USD"),
  str("--max-time", "<duration>", "Time limit the run finishes inside (seconds, or 90m / 2h)"),
  str("--max-duration", "<duration>", "Wall-clock cap (seconds, or 90m / 2h)"),
  bool("--no-pr", "Do not open a pull request"),
  bool("--dry-run", "Show the provider, model and cost cap this run would use; nothing runs"),
  str("--isolation", "<where>", "none, or worktree or checkout with container or host"),
  bool("--resume", "Resume an interrupted or cancelled run (optionally its run id)"),
  str("--model", "<model>", "Model tier or model id"),
  str("--session-model", "<tier>", "Pin every session: small, medium, high, or opus, sonnet, haiku"),
  str("--spec", "<file>", "Run against an edited spec as the authoritative intent"),
];

export const REGISTRY: readonly CmdSpec[] = [
  // ---- Bun-native (loki-ts dispatcher) ----
  cmd("version", "HIDE", "bun", "Show version", "Bun-native, no legacy dependency", { aliases: ["--version", "-v"] }),
  cmd("status", "KEEP", "bun", "Show run progress and how to resume interrupted work", "Reads both engines; fold legacy fields into the v10 view", { flags: [json, str("--compare", "<first-run-id> <second-run-id>", "Find the first recorded difference in local stage outcomes and test results"), bool("--badge", "Print the verified deploy badge"), bool("--probe", "Re-probe the last deploy health URL; exit 1 on regression"), bool("--follow", "Print one line per event until the run ends")], example: "loki status --json", evidence: suite("repo-record, on the code after 13.12.1: status in one folder names the live run in another") }),
  cmd("stats", "HIDE", "bun", "Run statistics: stages for where the time and dollars went, --outcomes for this repository's runs, --metering for usage per period", "Numbers per run (stats stages: where the time, dollars and tokens of a piece go); what became of changes is report scorecard", { subcommands: [{ ...sub("stages", "Where the time and dollars of the work delivered in the last 30 days went, part by part, with the longest one named", { flags: [bool("--json", "Print the answer as JSON")] }), evidence: codeOnly("not run") }], flags: [json, bool("--outcomes", "Cost per VERIFIED run, first-pass rate, sessions and wall time of this repository's runs"), bool("--metering", "Usage per organisation, team, repository or change, from the Control Plane")] }),
  cmd("doctor", "KEEP", "both", "Check setup and explain missing prerequisites; --json, --fix, --requirements, --repo (repo profile with a 0-100 readiness score and fixes)", "Core onboarding gate", { flags: [json, bool("--fix", "Apply safe fixes; with --repo, build or refresh the repo profile"), bool("--yes", "With --fix: run the claude install and login without asking"), bool("--airgap", "Air-gapped check"), bool("--numbers", "Compare this machine's runs with the Hub's and list every difference"), bool("--repo", "Print the repo profile and readiness score"), bool("--requirements", "Requirements per execution path"), bool("--fetch-agent", "Download the Agent SDK and its binary now (otherwise on first use of the API-key path)"), { ...bool("--cluster", "What this cluster or this machine's container runtime offers a box"), evidence: codeOnly("read from a stand-in cluster only; not run against a real cluster") }, { ...bool("--parts", "List every replaceable part with its mark; with an id and --test, --off or --on, act on that part"), evidence: codeOnly("local stand-ins only; no real system") }, { ...str("--model", "<name or address>", "Say what a model endpoint can do"), evidence: codeOnly("a stand-in endpoint only") }, bool("--test", "With --parts <id>: run the part's checks"), bool("--off", "With --parts <id>: turn the part off"), bool("--on", "With --parts <id>: put the part back"), { ...bool("--yes-stand-in", "With --model: say yes, on this machine, to a stand-in model on that host taking over when the model before it stops"), evidence: codeOnly("shown with stand-in models only") }, { ...str("--name-host", "<system>", "With --repo: say which system this repository's code host runs: gitlab or forgejo"), evidence: codeOnly("checked against local answerers only; no real server") }], example: "loki doctor --json", evidence: suite("cli-entrypoints and repo-record, on the code after 13.12.1: doctor --json is valid JSON; doctor prints the record section") }),
  cmd("provider", "FOLD", "both", "Show, list or set the AI provider", "Provider-agnostic core", { migrate: "loki config set provider NAME",
    subcommands: [
      sub("show", "Show current provider", { positionals: [{ name: "name", type: "dynamic", dynamic: "providers" }] }),
      sub("list", "List providers and install status"),
      sub("set", "Switch the active provider", { positionals: [{ name: "name", type: "dynamic", dynamic: "providers" }] }),
      sub("info", "Provider details; --json prints the capability contract", { positionals: [{ name: "name", type: "dynamic", dynamic: "providers" }] }),
      sub("matrix", "Capability matrix per provider and engine"),
    ],
  }),
  cmd("memory", "HIDE", "bun", "Cross-project learnings", "TypeScript; the project store is gone, the folder .loki-knowledge/ is what Loki remembers", {
    subcommands: [
      sub("list", "All learnings", { flags: [bool("--json", "Print the learnings summary as JSON")] }),
      sub("learn", "Learn lessons from a merged PR's review comments", { positionals: [{ name: "pr", type: "string" }] }),
      sub("lessons", "List PR review lessons with approval state, uses and outcomes; approve <id>, take-back <id> or apply <id> (same as loki lessons)", { flags: [bool("--json", "Print the lessons as JSON")] }),
      sub("brief", "Print the lessons and learnings block an engine10 run injects", { flags: [str("--task", "text", "Task text used to pick relevant lessons")] }),
      sub("show", "Show one learning"),
      sub("search", "Search learnings"),
      sub("stats", "Memory statistics"),
      sub("promote", "Promote a learning"),
      sub("forget", "Forget a learning"),
      sub("bring-back", "Bring back a note you forgot; it waits for a yes", { positionals: [{ name: "id", type: "string" }] }),
      sub("dropped", "List the notes you forgot", { flags: [bool("--json", "Print them as JSON")] }),
      sub("clear", "Delete the cross-project learnings (one type, or all with LOKI_AUTO_CONFIRM=true)"),
      sub("export", "Write the cross-project learnings to a JSON file"),
      sub("dedupe", "Remove duplicate learnings"),
    ],
  }),
  cmd("lessons", "HIDE", "bun", "Review lessons learned from merged PRs: list them, approve one so later runs read it, or write its proposed guidance edit", "R3 approved learning; the same subtree as loki memory lessons", {
    flags: [json], subcommands: [
      sub("approve", "Approve one lesson so every later run in this repository finds it in .loki-knowledge/reviews/ (on this machine)", { positionals: [{ name: "id", type: "string" }], flags: [str("--replaces", "<id>", "An older lesson this one replaces (repeatable): it is kept, and no run reads it"), str("--until", "<day or package@version>", "When it ends: a last day, or the version of a package at which it no longer holds")] }),
      sub("take-back", "Take the yes back: the lesson waits again, and what it replaced is read again", { positionals: [{ name: "id", type: "string" }] }),
      sub("apply", "Write the lesson's proposed AGENTS.md line or .loki-checklist.json item into the working tree for you to commit", { positionals: [{ name: "id", type: "string" }] }),
    ], example: "loki lessons approve prl-0123456789ab",
  }),
  cmd("knowledge", "HIDE", "bun", "What Loki has verified about this repository (the repo card); export writes it for a team to commit", "Shown by doctor --repo; the visible command list stays at 11", {
    flags: [json], subcommands: [sub("show", "Print the repo card, the committed knowledge a run would be given and .loki-knowledge/KNOWLEDGE.md"), sub("on", "Opt in to a separate knowledge pull request with knowledge.write: true in loki.yaml (you commit it)"), sub("off", "Set knowledge.write: false in loki.yaml (you commit it)"), sub("export", "Write .github/loki-repo-card.md"), sub("compact", "Fold merged .loki-knowledge/ run files into .loki-knowledge/INDEX.md (you commit it)"), sub("standards", "Organisation standards packs: validate, list the rules for paths, check the working tree (reported only)", { flags: [str("--pack", "<file|dir>", "Read only this pack (repeatable)"), str("--paths", "a,b", "Paths to list rules for or to check"), str("--base", "<ref>", "check: compare against this ref (default HEAD)")] }),
      // across repositories (knowledge/): code only until a person has run it on their own sources
      sub("add", "Connect a repository, a folder of checkouts, an owner's address, a file of addresses, a code host, a tracker or a document space, and read it once", { positionals: [{ name: "place", type: "string" }], flags: [bool("--list", "Show what would be added and add nothing"), str("--add-anyway", "<a,b>", "Add these although they are archived, forks or empty"), bool("--yes", "Go on without asking when disk space is short"), str("--scip", "<index.scip>", "A symbol index your own build made (repeatable)"), str("--traces", "<file>", "Service calls from tracing, as a JSON list of parent and child"), str("--ttl", "<hours>", "How long a reading of who can read it is good for (24)")] }),
      sub("remove", "Disconnect a source and delete what was read from it"),
      sub("sync", "Read the sources again: who can read them, then what changed", { flags: [bool("--full", "Read everything, not only what changed")] }),
      sub("sources", "What is connected, how fresh it is, who owns it, which repository calls which"),
      sub("find", "Look up a symbol, its references, a text or a fact in every connected source", { flags: [str("--source", "<name>", "Only this source"), str("--limit", "<n>", "At most this many answers (30)"), bool("--all", "Also facts that were retired"), str("--as", "<account>", "What this account would be told"), str("--run-as", "<account>", "Only what the account a run acts as can read too")] }),
      sub("fact", "Write down a fact tied to a file and a symbol", { flags: [str("--at", "<path>#<symbol>", "What the fact is about"), str("--source", "<name>", "The repository (this one)"), str("--check", "<command>", "A command that shows the rule holds; when it fails the rule is retired")] }),
      sub("confirm", "Say that a stale fact is still true of the code as it is now"),
      sub("drift", "Documents that no longer match the code"),
      sub("report", "What the last sync found different in who can read what"),
      sub("check", "Stale facts and leaks on Loki's planted cases, counted"),
      { ...sub("index", "Read again every repository a push event named and nobody has read since", { flags: [bool("--watch", "Go on until stopped")] }), evidence: codeOnly("#1027: a stand-in code host and indexer only; not measured on a public set yet") },
      { ...sub("share", "Who may read a connected checkout from other machines, through a Hub people sign in to", { positionals: [{ name: "name", type: "string" }], flags: [str("--with", "<org|team:id|user:id|nobody>", "Who, separated by commas"), str("--org", "<id>", "The sources of another organisation of this Hub")] }), evidence: codeOnly("#998: made-up organisations and sign-ins only") },
      { ...sub("link", "Which account of a code host, tracker or document store a signed-in person has", { positionals: [{ name: "user", type: "string" }], flags: [str("--source", "<name>", "The connected source")] }), evidence: codeOnly("#998: made-up organisations and sign-ins only") },
      sub("mcp", "Serve the knowledge layer to an agent on this machine over MCP, through the running Hub", { flags: [str("--run-as", "<account>", "Only what this account can read too")] })], example: "loki knowledge export",
  }),
  cmd("ask", "HIDE", "bun", "Cited answer from the project's docs, decision records and workspace repositories (no model call)", "Reads the same knowledge sources as the first implement brief; the visible command list stays at 11", {
    flags: [json], positionals: [{ name: "question", type: "string" }], example: "loki ask \"why are invoice totals rounded half to even\"",
  }),
  cmd("wide", "HIDE", "bun", "One change in every repository it applies to: find them, try a few, approve the way once, carry it through the rest in order", "Reads the knowledge layer of this machine; the visible command list stays at 11", {
    flags: [json, str("--only", "<a,b>", "Look in these repositories only"), str("--sign", "<words>", "What to look for; symbol:<name> or references:<name> looks for code"), str("--example", "<kind:ref>", "A first example: commit:<repo>@<sha>, issue:<repo>#<n> or file:<repo>:<path>"), ...widePlan],
    positionals: [{ name: "change", type: "string" }],
    subcommands: [
      sub("list", "List the wide changes of this machine", { flags: [json, bool("--all", "Finished and stopped ones too")] }),
      sub("show", "The stage, the counts and what waits for a person", { flags: [json, str("--place", "<place>", "Only those in, out, unsure or unread"), str("--repo", "<name>", "Only this repository"), str("--hits", "<n>", "How many of the lines found to print for each"), bool("--all", "List the ones that do not need it too")], positionals: [{ name: "id", type: "string" }] }),
      sub("scope", "Put a repository in or out of the scope, or change the plan", { flags: [str("--in", "<repo>", "Put this repository in"), str("--out", "<repo>", "Leave this repository out"), str("--why", "<text>", "The reason, kept with the decision"), str("--pilot", "<a,b>", "Try these first"), ...widePlan, bool("--go", "Approve the scope as well")], positionals: [{ name: "id", type: "string" }] }),
      sub("go", "Approve the scope, or decide what happens to each one a wave is held for", { flags: [str("--again", "<repo>", "Send this one again"), str("--leave-out", "<repo>", "Leave this one out"), str("--stand", "<repo>", "Let this result stand"), str("--rest", "<what>", "again, leave-out or stand for all the others"), str("--note", "<text>", "A note for the next try"), bool("--others", "Let the repositories that depend on a library go before its pull request is merged"), str("--use-version", "<version>", "The version they are to use, with --others"), noWait], positionals: [{ name: "id", type: "string" }] }),
      sub("way", "Read the way Loki wrote from the pilot; approve it or edit it", { flags: [bool("--approve", "Approve it under your name"), str("--edit", "<file>", "Replace the text with this file"), noWait], positionals: [{ name: "id", type: "string" }] }),
      sub("again", "Send one repository again with a note", { flags: [str("--note", "<text>", "What to do differently"), noWait], positionals: [{ name: "id", type: "string" }, { name: "repo", type: "string" }] }),
      sub("stop", "Stop the running tries; nothing is taken back", { flags: [str("--reason", "<text>", "Why")], positionals: [{ name: "id", type: "string" }] }),
      sub("undo", "List what taking each repository's change back would do; --apply does it through each run's undo", { flags: [json, bool("--apply", "Do it (LOKI_UNDO=1 is needed)"), str("--repo", "<a,b>", "Only these repositories")], positionals: [{ name: "id", type: "string" }] }),
      sub("run", "Go on carrying a change after the command that carried it was stopped", { flags: [json], positionals: [{ name: "id", type: "string" }] }),
      sub("events", "Everything that was decided, by whom and when", { flags: [json, str("--after", "<n>", "Only what came after this number")], positionals: [{ name: "id", type: "string" }] }),
      sub("look", "Search every repository again for what is left of the old way", { flags: [json], positionals: [{ name: "id", type: "string" }] }),
      sub("ready", "Mark the verified draft pull requests ready for review", { flags: [json, str("--repo", "<a,b>", "Only these repositories")], positionals: [{ name: "id", type: "string" }] }),
      sub("diff", "The change one repository's run made, to read before the way is approved", { flags: [json, str("--repo", "<name>", "The repository")], positionals: [{ name: "id", type: "string" }] }),
    ],
    example: "loki wide \"replace every call of oldlog.write with log.info\"",
  }),
  cmd("rollback", "FOLD", "bun", "Restore .loki/ state from a checkpoint", "Checkpoint restore is engine-neutral", { migrate: "loki undo <run>",
    subcommands: [
      sub("list", "List checkpoints", { flags: [bool("--json", "Print the checkpoints as a JSON array")] }),
      sub("show", "Show a checkpoint", { positionals: [runId] }),
      sub("to", "Restore a checkpoint", { positionals: [runId] }),
      sub("latest", "Restore the latest checkpoint"),
      sub("deploy", "Print the provider rollback command for the last deploy (read-only)"),
    ],
  }),
  cmd("backup", "REMOVED", "bash", "Back up dashboard state (audit log, checkpoint) with a sha256 manifest", "Removed", { migrate: "Use: loki control backup <file>" }),
  cmd("restore", "REMOVED", "bash", "Restore dashboard state from a verified backup archive", "Removed", { migrate: "Use: loki control restore <file>" }),
  cmd("receipt", "KEEP", "both", "Inspect and share proof-of-run receipts", "The Evidence Receipt", {
    evidence: codeOnly("receipts are signed on real runs, but only receipt key has a suite leg; show, share, card and bundle have none"),
    aliases: ["proof"],
    subcommands: [
      sub("key", "Print the public key that signs receipts (same as loki keys export)"),
      sub("list", "List receipts"),
      sub("show", "Show a receipt", { positionals: [runId] }),
      sub("open", "Open a receipt", { positionals: [runId] }),
      sub("share", "Share a receipt", { positionals: [runId] }),
      sub("card", "Write the receipt as a card to share: SVG, PDF and text", { positionals: [runId], flags: [str("--out", "<dir>", "A new or empty folder for the files (default ./loki-card-<run-id>)"), bool("--no-repo", "Leave the repository name out"), bool("--no-ask", "Leave out what was asked"), bool("--no-cost", "Leave the cost out")] }),
      sub("md", "Print a Markdown summary of a receipt", { positionals: [runId] }),
      sub("line", "Say which run, request and acceptance lines a line of code came from", { positionals: [{ name: "path:line", type: "string" }] }),
      sub("files", "Write the proof as files: the readable page, the signed statement and the pictures", { positionals: [runId] }),
      sub("bundle", "Write a self-verifying receipt bundle", { positionals: [runId] }),
    ],
  }),
  cmd("wiki", "FOLD", "both", "Cited codebase wiki and Q&A", "Bun-native knowledge feature", { migrate: "loki chat",
    subcommands: [
      sub("generate", "Generate the wiki"),
      sub("show", "Show a section", { positionals: [{ name: "section", type: "string" }] }),
      sub("ask", "Ask a question", { positionals: [{ name: "question", type: "string" }] }),
    ],
  }),
  cmd("control", "KEEP", "bun", "Open and manage Loki Hub (open, serve, share, service, link, connect, backfill, prune, stop, status, jobs)", "D56 control plane, on by default", {
    evidence: suite("control-ui, on the code after 13.12.1"),
    subcommands: [
      sub("notify", "Send a test notice through each channel that is set", { positionals: [{ name: "action", type: "enum", values: ["test"] }], flags: [str("--channel", "<name>", "One channel only"), json] }),
      sub("open", "Open the dashboard in your browser (starts it when needed)", { flags: [bool("--no-open", "Print the URL only"), fromSource] }),
      sub("serve", "Run the control plane and UI", { flags: [port, dbFlag, fromSource] }),
      sub("backfill", "Ship DIR/.loki/runs to the control plane", { positionals: [{ name: "dir", type: "path" }] }),
      sub("prune", "Delete matching runs", { flags: [str("--repo", "<owner/name>", "Repository to prune"), str("--before", "<iso-date>", "Prune runs before this date"), bool("--dry-run", "Report only"), dbFlag] }),
      sub("stop", "Stop the running control plane; with --all, the kill switch (same as loki stop --all): mark every open program stopped and stop every live Loki 10 run", { flags: [bool("--all", "The kill switch"), fromSource, ...FLEET_STOP_FLAGS] }),
      sub("status", "Show control plane reachability", { flags: [bool("--json", "Print one JSON object")] }),
      sub("jobs", "Recurring jobs, work that starts by itself: list them with when each starts, how it is doing, last start, cost and pace; add one; turn one on or off; run one now; move the old schedules over", { positionals: [{ name: "action", type: "enum", values: ["list", "add", "on", "off", "run", "move"] }], flags: [str("--when", "<time>", "add: when it starts, such as \"every day at 02:00\""), str("--what", "<work>", "add: owner/repo#12, or the task in words"), str("--owner", "<name>", "add: who answers for it (default: you)"), str("--stand-in", "<name>", "add: who answers when the owner is away (default: the owner)"), json], evidence: codeOnly("new; shown against a stand-in Hub only") }),
      sub("runners", "Experimental: the receipt keys Hub runners reported (keys), and the owner's trust or revocation of one (trust, revoke <runner-id> <kid>); a loki start --program --hub part counts only under a trusted key", { positionals: [{ name: "action", type: "enum", values: ["keys", "trust", "revoke"] }] }),
      sub("grants", "What a goal may do without asking again: list the grants, give one, take one back (a person only)", { flags: [str("--goal", "<id>", "The goal the grant is for"), str("--actions", "<list>", "Actions it covers, separated by commas (pr.open, deploy.preview, package.add, merge:<kind>)"), str("--repos", "<list>", "Repositories it covers, separated by commas; no wildcard"), str("--targets", "<list>", "Targets it covers, separated by commas"), str("--until", "<iso-date>", "When it ends, at most 90 days ahead"), str("--limit", "<n>", "How many times it may be used"), str("--limit-usd", "<usd>", "The most it may spend in all"), json], positionals: [{ name: "action", type: "enum", values: ["list", "give", "take-back"] }], evidence: codeOnly("new; shown against a stand-in Hub only") }),
      sub("holes", "Known holes in the dependency files: scan this folder, list what is kept, ask the Hub for a fix, record a person's decision, set the rule, make the report", { positionals: [{ name: "action", type: "enum", values: ["scan", "list", "fix", "decide", "rule", "report", "import", "imported", "fix-imported", "help"] }], flags: [json, bool("--csv", "report: comma separated rows"), str("--group", "<key>", "fix: one group only"), str("--reason", "<text>", "decide: why"), str("--until", "<date>", "decide: when it ends"), str("--set", "<file>", "rule: set it from this JSON file"), str("--repo", "<owner/name>", "import: the repository the findings are of"), bool("--yes", "fix-imported: start without a question")], evidence: codeOnly("known holes lane 7: stand-in scanner and stand-in Hub only; no real advisory service or shared Hub tried") }),
      sub("chat", "Who in chat is which person (`people`, `match`, `unmatch`), how the chat door is connected, and whether it answers", { positionals: [{ name: "action", type: "enum", values: ["people", "match", "unmatch", "test", "status", "door", "manifest"] }], flags: [json], evidence: codeOnly("stand-in only, not run") }),
      sub("playbooks", "Saved ways of doing a piece of work: list, save from a run, write, run, remove, restore", { positionals: [{ name: "action", type: "enum", values: ["list", "save", "write", "run", "remove", "restore"] }], flags: [json, str("--name", "<name>", "save: the name to keep it under"), str("--repo", "<owner/name>", "run: the repository"), str("--goal", "<text>", "run: the goal"), bool("--yes", "run: start without a question")], evidence: codeOnly("stand-in only, not run") }),
      sub("tools", "The company tools runs may call: list, add, allow or refuse, turn writes on or off, test, call, past calls, remove or forget the sign-in", { positionals: [{ name: "action", type: "enum", values: ["list", "add", "rule", "test", "call", "calls", "remove"] }], flags: [str("--key-ref", "<name>", "add: the name of the key in the secrets store"), str("--args", "<json>", "call: the arguments"), str("--run", "<id>", "calls: one run only"), bool("--yes", "add: agree to a server on another host"), str("--writes", "<on|off>", "rule: turn the server's writes on or off"), bool("--forget", "remove: keep the server and delete its sign-in")], evidence: codeOnly("stand-in only, not run") }),
      sub("signals", "Signals from other systems and the proposals made from them", { positionals: [{ name: "action", type: "enum", values: ["send", "list", "accept", "reject", "withdraw", "sources", "source-add", "source-test", "source-remove"] }], flags: [json, str("--repo", "<owner/name>", "accept: the repository; source-add: the repository its signals are about"), str("--secret", "<ENV_NAME>", "source-add: the name of the secret that proves the sender"), str("--label", "<label>", "source-add: only issues with this label (github)"), str("--rule", "\"<words>\"", "source-add rule: the words a log line must hold"), bool("--yes", "accept: start without a question; source-add: replace a source of that name")], evidence: codeOnly("stand-in only, not run") }),
      sub("book", "The book of a repository: make (the cost first, then --yes), show, save, edit a paragraph, start or drop an edit", { positionals: [{ name: "action", type: "enum", values: ["make", "show", "save", "edit", "start", "drop"] }], flags: [json, str("--repo", "<owner/name>", "The repository (default: the one of this folder)"), bool("--yes", "make, start: without a question"), bool("--go-on", "make: keep the chapters already written"), bool("--older", "make: only the chapters older than the code"), bool("--take-over", "make: write here a book another Hub is writing, keeping its chapters"), str("--language", "<documents|english>", "make: write in the language of the documents, or in English")], evidence: codeOnly("stand-in only, not run") }),
      sub("a2a", "Work other agents ask this Hub for: the card, the tasks, cancel one, and the services that may start work inside a limit", { positionals: [{ name: "action", type: "enum", values: ["card", "tasks", "cancel", "callers", "caller-add", "caller-remove"] }], evidence: codeOnly("stand-in only, not run") }),
      sub("env", "Saved set-up environments: save, list, open, forget; keep on or off sets the Environments switch", { positionals: [{ name: "action", type: "enum", values: ["save", "list", "open", "forget", "keep"] }], flags: [str("--repo", "<owner/name>", "save: the repository")], evidence: codeOnly("stand-in only, not run") }),
      sub("train", "Work waiting behind other work that touches the same files", { positionals: [{ name: "action", type: "enum", values: ["list"] }], flags: [str("--repo", "<owner/name>", "Only this repository")], evidence: codeOnly("stand-in only, not run") }),
      sub("backlog", "Sort a repository's open issues into groups, show them, and set how many ready ones are taken a day (take, take off), under the Backlog switch", { positionals: [{ name: "action", type: "enum", values: ["sort", "show", "take"] }], flags: [str("--per-day", "<n>", "take: how many ready issues to start a day"), str("--groups", "<list>", "take: which groups, such as ready")], evidence: codeOnly("stand-in only, not run") }),
      sub("preview", "A running preview of an app: up, list, down", { positionals: [{ name: "action", type: "enum", values: ["up", "list", "down"] }], flags: [str("--work", "<id>", "up: the piece of work it belongs to"), str("--commit", "<sha>", "up: the commit to start"), str("--id", "<id>", "up: the Hub's id for this start")], evidence: codeOnly("stand-in only, not run") }),
      sub("estate", "What your repositories are built on: scan, show, add or remove a standing rule", { positionals: [{ name: "action", type: "enum", values: ["scan", "show", "rule", "start"] }], evidence: codeOnly("stand-in only, not run") }),
      sub("teams", "Monthly money pools per team: show, set, remove", { positionals: [{ name: "action", type: "enum", values: ["pools", "pool"] }], flags: [str("--owner", "<person>", "pool set: who owns the pool")], evidence: codeOnly("stand-in only, not run") }),
      sub("numbers", "A number read before and after a change: add a source, watch, read, list", { positionals: [{ name: "action", type: "enum", values: ["source", "watch", "read", "list"] }], flags: [str("--key-ref", "<name>", "source add: the name of the secret holding its key"), str("--work", "<id>", "watch: the piece of work"), str("--window", "<minutes>", "watch: how long after it goes live"), str("--source", "<name>", "watch: which source, when there is more than one"), str("--live-at", "<time>", "watch, read: when the change went live")], evidence: codeOnly("stand-in only, not run") }),
      sub("events", "Send this Hub's events to another system: set, test, tail, off; and your own steps asked about each open change (stations list, add, test, remove)", { positionals: [{ name: "action", type: "enum", values: ["out", "stations"] }], flags: [str("--secret-ref", "<name>", "out set: the name of the secret that signs each event")], evidence: codeOnly("stand-in only, not run") }),
      sub("backup", "Copy the Hub's store and its files, without kept keys unless --with-keys", { positionals: [{ name: "file", type: "path" }], flags: [bool("--with-keys", "Keep the kept keys in the copy"), bool("--files-only", "Copy only receipts, logs, pictures and proof pages"), bool("--check", "Check a copy and its files offline")], evidence: codeOnly("not run") }),
      sub("restore", "Put a copy of the Hub's store back, with the Hub stopped", { positionals: [{ name: "file", type: "path" }], flags: [bool("--loaded", "A database server dump was loaded by hand: end its sign-ins and hold its queue")], evidence: codeOnly("not run") }),
      sub("drill", "Rehearse a lost worker and a stale approval on throwaway work; asks a person first", { flags: [str("--db", "<path>", "the Hub store to record in")], evidence: codeOnly("not run") }),
      sub("upgrade-preview", "List the store migrations this version would apply, and the backup step; changes nothing", { flags: [str("--db", "<store>", "A SQLite file or a postgres:// address"), bool("--json", "Print as JSON")], evidence: codeOnly("not run") }),
      sub("leave", "Check each step of leaving (export, verify, delete, uninstall); deletes nothing", { positionals: [{ name: "step", type: "enum", values: ["export", "verify", "delete", "uninstall"] }], flags: [str("--export", "<file>", "The copy you made"), str("--db", "<store>", "A SQLite file or a postgres:// address"), bool("--json", "Print as JSON")], evidence: codeOnly("not run") }),
      sub("setup", "Turn on the parts that fit one person, a team or a company after one yes to the list and what each uses; --undo puts the last set-up back", { positionals: [{ name: "profile", type: "enum", values: ["me", "team", "company"] }], flags: [bool("--yes", "Without a question"), bool("--undo", "Turn off what the last set-up turned on")], evidence: codeOnly("not run") }),
      sub("share", "Open this Hub to your network (a sign-in page at a second address), close it again, or show where it is open", { positionals: [{ name: "action", type: "enum", values: ["off", "status"] }], flags: [bool("--phone", "Over https, with a one-time link that signs your phone in as the owner"), str("--port", "<n>", "The network port (default 47822)"), str("--name", "<host>", "Another name people use for this computer; repeat for more"), { name: "--cert", type: "path", desc: "A certificate (PEM) so the connection is encrypted; give --key with it" }, { name: "--key", type: "path", desc: "The certificate's private key (PEM)" }, ...AWAY_FLAGS], evidence: codeOnly("new; shown against a stand-in Hub only, no second computer on a real network") }),
      sub("service", "Keep the Hub running all the time: install or remove a LaunchAgent (macOS) or a systemd user service (Linux), and print the set-up link", { positionals: [{ name: "action", type: "enum", values: ["install", "uninstall", "status"] }], flags: [bool("--share", "install: also open it to your network")], evidence: codeOnly("new; the unit text only, no unit installed on a real machine") }),
      sub("link", "Print a new one-time owner link for this computer's Hub, for set-up or when nothing else lets you in", { flags: [bool("--setup", "Land on the set-up page"), bool("--phone", "A link for your phone, once the Hub is open to it (share --phone)")], evidence: codeOnly("new; shown against a stand-in Hub only") }),
      sub("connect", "Make this computer use the Hub at an address as you (a code, then Connect in the Hub); connect off forgets it", { positionals: [{ name: "address", type: "string" }], evidence: codeOnly("new; shown against a stand-in Hub only") }),
      sub("unattended", "Opt-in login helper that continues open programs after a reboot or logout", { positionals: [{ name: "action", type: "enum", values: ["install", "uninstall", "status", "resume", "reconcile", "help"] }] }),
    ],
  }),
  cmd("runs", "HIDE", "bun", "List runs across registered projects; --remote lists this repository's Loki pull requests with each receipt's verdict and trust", "R100-008: one list over the loki projects registry", { flags: [json, bool("--remote", "This repository's Loki pull requests on GitHub, each receipt verified, unchecked or unverified; refreshes this machine's run record"), bool("--outcomes", "What happened to this repository's Loki pull requests after delivery: merged as delivered or edited, closed, reverted, checks (reads GitHub first unless --no-refresh)"), bool("--no-refresh", "With --outcomes: print only what the record holds, no GitHub read"), bool("--network", "What a run reached and what was refused, from the record kept outside the session (add a run id; --json for the data)"), bool("--commands", "With --network: each command on the record, masked, one per line"), { name: "--compare", type: "enum", values: ["knowledge", "outcomes", "lessons"], desc: "This repository's recorded runs with and without shared knowledge, the earlier-outcomes block or lessons in the brief: finish rate, cost, time, fix rounds; says when there are too few runs" }, str("--export", "<file>", "Write this repository's run record (results, reasons, cost, signed receipts) to one new file"), str("--import", "<file>", "Load an exported record of this repository; a changed or cut file is refused whole"), bool("--imported", "List the imported runs, each with where it is from and whether its signature was checked here"), str("--pubkey", "<file>", "With --import or --imported: check receipt signatures against this public key")] }),
  cmd("intent", "FOLD", "bun", "Show a past run's intent card", "Read-only intent view", { migrate: "loki status <run>", subcommands: [sub("show", "Print the intent card and answer", { positionals: [runId] })] }),
  cmd("kpis", "REMOVED", "bash", "KPI snapshot", "It read council and iteration files nothing writes; one of the four reports the scorecard replaces", { migrate: "Use: loki report scorecard" }),
  cmd("improve", "HIDE", "bun", "Why runs fail, where each cause is fixed, and a counted improvement loop (causes, why, loop, mark, agreement, export)", "New: no command owns cross-run failure causes; stats --outcomes owns numbers per run, lessons owns PR lessons", {
    evidence: suite("outcome-metrics, on the code after 13.12.1: loki improve --json prints the causes schema"),
    flags: [json, bool("--detail", "Add the rule, layer, confidence and evidence"), str("--since", "<30d|12h|YYYY-MM-DD>", "Only runs since then")],
    subcommands: [
      sub("causes", "The ranked causes for this repository (the default)", { flags: [json, bool("--detail", "Add the rule, layer, confidence and evidence"), str("--since", "<30d|12h|YYYY-MM-DD>", "Only runs since then")] }),
      sub("why", "Who is responsible for one run, step by step", { positionals: [runId], flags: [json, bool("--detail", "Add the rule, layer, confidence and evidence")] }),
      sub("loop", "Starts by itself at the first run end. Candidates, their counts and history; promote, rollback, off, observe, enforce", { flags: [json, bool("--detail", "Add the counts behind each state")],
        subcommands: [sub("promote", "Apply one lesson candidate", { positionals: [{ name: "candidate", type: "string" }] }), sub("rollback", "Take back one candidate", { positionals: [{ name: "candidate", type: "string" }] }), sub("off", "Turn the loop off"), sub("observe", "Count only; promotion by a person"), sub("enforce", "Promotion by the loop")] }),
      sub("mark", "Mark a blame or a reviewer finding right or wrong", { positionals: [runId, { name: "item", type: "string" }, { name: "mark", type: "enum", values: ["right", "wrong"] }], flags: [str("--note", "<text>", "A note kept with the mark")] }),
      sub("agreement", "How often blame and reviewer findings were marked right, with counts", { flags: [json] }),
      sub("export", "Allow, deny, or write the training file", { flags: [json, bool("--training", "Write the training file (required)"), { name: "--out", type: "path", desc: "The file to create (must not exist)" }],
        subcommands: [sub("allow", "Allow export for this checkout from now on"), sub("deny", "Stop export for this checkout")] }),
    ],
  }),
  cmd("report", "HIDE", "both", "Reporting: scorecard, cost, export, release-notes", "Mixed route; only scorecard is Bun", {
    subcommands: [
      sub("scorecard", "What became of the changes Loki labelled, by kind, beside the changes people made here", { flags: [json, bool("--all", "Every repository on this machine that Loki worked in"), bool("--no-refresh", "Do not read the code host first"), bool("--send", "Send the rows to the Hub, for the figures of an organisation and a company"), str("--sample", "<n>", "List closed changes with their links, to check by hand"), { name: "--out", type: "path", desc: "Write one page you can hand to someone (must not exist)" }] }),
      sub("cost", "Cost report"),
      sub("export", "Export session", { positionals: [{ name: "format", type: "enum", values: ["json", "markdown", "csv", "timeline", "vibe-kanban"] }] }),
      sub("release-notes", "Changes in a <from>..<to> range", { flags: [str("--format", "<text|json>", "Output format")] }),
    ],
  }),
  cmd("crash", "HIDE", "bun", "Inspect or submit scrubbed crash reports", "Local-only crash plumbing", {
    subcommands: [sub("list", "List stored crash reports"), sub("show", "Show one scrubbed crash report"), sub("submit", "Submit a scrubbed crash report"),sub("help", "Show crash usage")],
  }),
  cmd("contract", "HIDE", "bun", "Print the spec delivery contract", "v10 delivery contract", { positionals: [{ name: "spec", type: "path" }] }),
  cmd("start", "KEEP", "both", "Run the autonomous build (a `jira:KEY` or `linear:KEY` ref also writes the outcome back to that ticket, see docs/trackers.md); an interrupted or cancelled run is offered for resume or a fresh start, and --fresh skips the offer", "One engine (engine10); flags still legacy-shaped", { flags: startFlags, positionals: [{ name: "spec", type: "path" }], example: "loki start ./prd.md --provider claude", evidence: realRun("11.213.0 to 11.216.1: issues on a public repository, each a pull request with a signed receipt") }),
  cmd("slack", "HIDE", "bun", "Slack inbound handler", "Bun-native integration", { subcommands: [sub("serve", "Serve the Slack handler", { flags: [port, str("--host", "<host>", "Bind host")] })] }),
  cmd("queue", "FOLD", "bun", "Overnight issue queue with a morning digest", "Governor-aware batch of issue-mode runs", { migrate: "loki start owner/repo#1 owner/repo#2", subcommands: [sub("add", "Queue issue refs", { positionals: [{ name: "issue", type: "string" }] }), sub("list", "Show the queue", { flags: [bool("--json", "Print the queued refs as a JSON array")] }), sub("remove", "Take issue refs out of the queue", { positionals: [{ name: "issue", type: "string" }] }), sub("clear", "Empty the queue"), sub("run", "Process the queue", { flags: [bool("--no-pr", "Do not open pull requests"), str("--max-total-cost", "<usd>", "Stop before the next item once cumulative spend reaches this cap")] }), sub("unhold", "Put a held item back in the queue", { positionals: [{ name: "item", type: "string" }] }),
    sub("worker-identity", "Read the current Hub worker identity without taking a lease", { flags: [...workerIdentityPins, json] }),
    sub("work-pinned", "Run a Hub worker with all three identity pins required on each lease", { flags: [...workerIdentityPins,
      bool("--any-repo", "Poll repositories covered by the worker's enrollment"), bool("--once", "Poll for one item and exit"),
      bool("--no-pr", "Do not open pull requests"), str("--max-total-cost", "<usd>", "Stop before the next item once cumulative spend reaches this cap")] })] }),
  cmd("runner", "HIDE", "bun", "Run Loki on a machine that is always on: it takes work from the Hub, goes on after a restart, and can be started, answered and stopped from chat or the tracker", "The queue worker as a runner (docs/runner.md)", { subcommands: [
    sub("start", "Take work from the Hub until stopped", { flags: [bool("--once", "Stop after one piece of work"), bool("--no-pr", "Do not open pull requests"), str("--max-total-cost", "<usd>", "Take no further work once the spend here reaches this")] }),
    sub("give", "Hand this folder's run, or an issue's, to a runner; it goes on there under the same run id", { flags: [bool("--no-pr", "The runner opens no pull request for it")], positionals: [{ name: "run", type: "dynamic", dynamic: "runs" }] }),
    sub("listen", "Start work, answer, approve and stop from team chat and the tracker", { flags: [port, str("--host", "<host>", "Bind host")] }),
  ] }),
  cmd("outbox", "HIDE", "bun", "Inspect and drain the outbound spool (LOKI_OUTBOX=1)", "Operator view of ticket and change-record deliveries", { subcommands: [sub("list", "Show spooled deliveries: key, target, ticket, state, attempts, age, last error", { flags: [bool("--json", "Print the entries as a JSON array")] }), sub("drain", "Deliver what is due now with the current settings"), sub("clear", "Delete one dead entry (a pending one with --pending)", { flags: [bool("--pending", "Also remove a pending entry, without delivering it")], positionals: [{ name: "key", type: "string" }] })] }),
  cmd("issues", "FOLD", "bun", "Run every open issue in a repo and open PRs", "Mass issue pickup on the T7 queue", { migrate: "loki start owner/repo --label L --limit N --parallel K", evidence: ISSUES_RUN_SUITE,
    subcommands: [sub("run", "Triage and run open issues; split too-large ones into stacked PRs", {
      example: "loki issues run owner/repo --label bug --limit 10",
      positionals: [{ name: "repo", type: "string" }],
      flags: [str("--label", "<label>", "Only issues with this label"), { name: "--limit", type: "int", placeholder: "<n>", desc: "At most this many issues" }, { name: "--parallel", type: "int", placeholder: "<k>", desc: "Runs at once, at most 4 (separate worktrees); default min(4, issue count)" }, bool("--draft", "Open every PR as a draft"), bool("--dry-run", "List, dedupe and show the plan; no model calls"), bool("--json", "With --dry-run: print the plan as JSON (number, decision, reason, covered_by_pr)"), bool("--yes", "Skip the cost confirmation (CI)"), bool("--comment", "Comment the triage reason on skipped issues and the slice plan on split ones"), bool("--triage", "Triage each issue first (one planning call each) instead of running it whole"), bool("--no-split", "Never split: by default an issue whose whole run fails or hits a cap is split once into stacked PRs")],
    }), sub("close", "Close an issue whose pull request is merged: writes up what was done, links the pull request, sets its labels", {
      example: "loki issues close owner/repo#42",
      positionals: [{ name: "issue", type: "string" }],
      flags: [{ name: "--pr", type: "int", placeholder: "<n>", desc: "The merged pull request that did the work; default: the newest one that says it is for this issue" }, bool("--dry-run", "Show the comment and the labels; change nothing"), bool("--json", "Print the plan as JSON; with --yes, close it and print the result"), bool("--yes", "Skip the confirmation")],
    })],
  }),
  cmd("claim", "HIDE", "bun", "List the issue claims on origin (loki/issue-N branches) or take a stopped holder's issue over", "ADR-0007 branch claim and fence", { subcommands: [sub("list", "Claims on origin with tip, holder run, pull request and squat flags", { flags: [bool("--json", "Print the claims as a JSON array")] })], flags: [{ name: "--takeover", type: "int", placeholder: "<n>", desc: "Take issue <n> over: one fast-forward commit leased on the tip shown; the old holder's next push is refused" }, bool("--yes", "With --takeover: skip the confirmation")], example: "loki claim --takeover 42" }),
  cmd("undo", "KEEP", "bun", "Plan or apply an undo of a run", "UNDO-1/2: --plan is read-only, apply behind LOKI_UNDO=1", { flags: [str("--distrust", "<run>", "Mark a run not trusted: what it taught is withdrawn and the runs that used it are listed"), str("--why", "<text>", "With --distrust: the reason"), str("--check", "<text>", "With --distrust, in place of a run: list the merged changes with a label resting on this check; reads only"), bool("--plan", "Read-only plan"), bool("--list", "List runs that can be undone"), bool("--dry-run", "Report what would be undone; change nothing"), bool("--json", "JSON plan (with --plan)"), bool("--allow-unsigned", "Accept an unsigned receipt (with --plan)"), bool("--yes", "Skip the confirm prompt"), bool("--close-pr", "Also close the PR")], positionals: [{ name: "run", type: "dynamic", dynamic: "runs" }] }),
  cmd("compare-fixes", "HIDE", "bun", "Compare two or more candidate fixes on one base commit with the same checks, each in a container with no network", "No existing command compares fixes made outside one run", { evidence: codeOnly("New. It has not been run on a real pull request."), flags: [str("--repo", "<owner/name>", "The repository"), str("--base", "<sha>", "The base commit every candidate is compared on"), str("--check", "<cmd>", "A check command; repeat for more"), str("--pr", "<n|url>", "A candidate pull request; repeat"), str("--patch", "<file>", "A candidate patch file; repeat"), { name: "--out", type: "path", desc: "Where compare.json and compare.md go" }] }),
  cmd("verify-pr", "HIDE", "bun", "Run a PR's checks on base and head in a container", "VPR-2: fail-to-pass check (VERIFIED from the issue, TESTED from the PR's own tests)", { evidence: realRun("11.247.0 release notes: one real pull request, asklokesh/FireLater#115, TESTED in 175 seconds, 7 tests failed on the base commit and passed on the pull request; only the TESTED result is recorded as measured, and the reusable workflow had not run on GitHub at 11.247.0 (11.247.1 fixed a missing Bun there)"), flags: [{ name: "--out", type: "path", desc: "Result directory" }, bool("--json", "Print the verdict object on stdout"), { ...str("--history", "<n>", "Replay the last N merged pull requests in the background and count the wrong holds and the NOT PROVEN ones"), evidence: codeOnly("Tested on three made-up pull requests. No repository's history has been replayed yet.") }], positionals: [{ name: "pr", type: "string" }], subcommands: [sub("init", "Write .github/workflows/loki-verify.yml (the Loki verify check on every pull request)", { flags: [bool("--force", "Replace an existing file"), { ...bool("--attest", "Run it from the default branch, where a pull request cannot change it, and sign each result"), evidence: codeOnly("tested with a stand-in GitHub and a stand-in Sigstore; no pull request on GitHub has been signed yet") }] }), sub("attest", "Sign a saved result as the workflow that made it (its sign job runs this)", { flags: [{ name: "--from", type: "path", desc: "The check's verify-pr-result.json" }, { name: "--out", type: "path", desc: "Where the signed statement goes" }], evidence: codeOnly("tested with a stand-in GitHub and a stand-in Sigstore; no pull request on GitHub has been signed yet") }), sub("respond", "Same as loki address: answer review comments on a Loki PR (--post pushes and replies)", { positionals: [{ name: "pr", type: "string" }] }), sub("explain", "Print the clause matrix in at most 60 lines", { positionals: [{ name: "pr", type: "string" }] }), sub("reseal", "Write the receipt status, or with --from turn a saved result into the Loki verify check", { flags: [{ name: "--from", type: "path", desc: "A saved verify-pr-result.json (nothing is run)" }, bool("--post", "Post the check on the head commit"), { name: "--head", type: "string", desc: "The head commit the check is for" }, bool("--require-verified", "Exit 1 unless the result is VERIFIED")], positionals: [{ name: "pr", type: "string" }] })] }),
  cmd("practice", "KEEP", "bun", "Replay reviewed changes from issues and report test results. Include cost, time and the reason for each result", "The building half beside verify-pr --history; started only by a person", { evidence: codeOnly("Shown with stand-ins only. No repository has been practised on yet."), flags: [bool("--unreviewed", "Fill up with merged changes nobody but their author reviewed, counted apart"), str("--models", "a,b", "Build each change once by each of these models, to compare them on the same changes"), bool("--yes", "Start without a question, after the price is printed"), bool("--detach", "Return at once and leave the practice running; without a terminal it always does")], positionals: [{ name: "count", type: "string" }, { name: "repo", type: "string" }], subcommands: [sub("status", "How far the last practice is, with the result and reason of each change", { positionals: [{ name: "repo", type: "string" }] }), sub("stop", "End the running practice; finished changes keep their result", { positionals: [{ name: "repo", type: "string" }] })] }),
  cmd("address", "HIDE", "bun", "Answer review comments on a pull request: on one Loki opened, fix its branch; on any other, propose each fix as its own pull request into that branch", "R1 PR review loop: one run per comment; --post pushes and replies on a Loki pull request, and elsewhere opens a pull request per fix", { flags: [bool("--post", "On a Loki pull request: push the branch and post one reply per comment. On any other: one run and one reply per comment, and its branch is never pushed"), bool("--update", "Loki pull requests only. Only bring the branch up to date: merge its target into it (a merge commit, never a rebase or a forced push), check it again, push and say so only when the check holds"), bool("--watch", "Loki pull requests only. Keep following the pull request from fresh clones until it is merged or closed (7 days at most)"), { name: "--interval", type: "int", placeholder: "<s>", desc: "With --watch: seconds between passes, 30 to 86400 (default 300)" }, bool("--once", "With --watch: one pass, then stop"), { name: "--dir", type: "path", desc: "With --watch: where the clones and kept replies go" }], positionals: [{ name: "pr", type: "string" }] }),
  cmd("app-proof", "HIDE", "bun", "Show that an app does what its acceptance lines say, check the safety list before a publish, rerun the lines on a live link", "#910: one script per line from a session that did not build the app, with a recording and a stub-out run; the label follows the lines only", { subcommands: [sub("run", "Start the app from a clean checkout, write and run one script per acceptance line, keep a recording per line", { flags: [str("--url", "<url>", "Use this running app instead of starting one"), str("--live-url", "<url>", "Also run every script on this live link"), str("--lines", "<file>", "Acceptance lines, one per line"), str("--brief", "<text>", "The brief given to the checker session"), bool("--no-safety", "Skip the safety list")], positionals: [{ name: "run-id", type: "dynamic", dynamic: "runs" }] }), sub("safety", "The fixed safety list: a secret in the client bundle, a route open to a visitor who has not signed in, row level security off, a development database at production", { flags: [str("--url", "<url>", "The running app, for the open-route check")], positionals: [{ name: "folder", type: "path" }] }), sub("accept", "A named person takes one finding of the safety list on purpose, with a reason", { flags: [str("--by", "<name>", "Who accepts it"), str("--reason", "<text>", "Why it is meant to be so"), bool("--withdraw", "Take an earlier yes back"), { name: "--dir", type: "path", desc: "The app's folder (default: this one)" }, str("--url", "<url>", "The running app, for a new reading")], positionals: [{ name: "finding", type: "string" }] }), sub("rerun", "Run the kept scripts again against a live link", { flags: [str("--live-url", "<url>", "The live link")], positionals: [{ name: "run-id", type: "dynamic", dynamic: "runs" }] }), sub("show", "Print a run's app proof", { positionals: [{ name: "run-id", type: "dynamic", dynamic: "runs" }] })], evidence: codeOnly("#910 to #914: shown by hermetic stub runs only (a stub checker session, a stub app, a local stand-in for the live link); no real app or model run yet") }),
  cmd("answer", "HIDE", "bun", "Answer a BLOCKED run (it continues under the same run id), or a review question on a NOT PROVEN run", "v10 blocked-run flow; review questions on NOT PROVEN runs", { flags: [str("--text", "<text>", "Answer text inline; on a NOT PROVEN run's review question it is posted on the issue and the next loki start continues the draft with it"), str("--choice", "<n>", "Pick one of the offered answers by number"), bool("--decide", "Let Loki decide from the issue and the project; the run is labelled NOT PROVEN until a person confirms"), bool("--accept", "On a NOT PROVEN run's review question: record that the change is fair as it is (the Hub's It is fair decision)")], positionals: [{ name: "run", type: "dynamic", dynamic: "runs" }] }),
  cmd("engine10", "HIDE", "bun", "The engine loki start runs; not a command you type", "The v10 engine", {}),
  cmd("internal", "HIDE", "bun", "Internal plumbing for the bash CLI", "Hidden plumbing", {}),
  cmd("completion", "HIDE", "bun", "Generate shell completions", "Hidden plumbing; completions install themselves", { aliases: ["completions"], positionals: [{ name: "shell", type: "enum", values: ["bash", "zsh", "fish", "install"] }] }),
  cmd("__complete", "HIDE", "bun", "Dynamic completion values", "Hidden plumbing for generated completions", { positionals: [{ name: "kind", type: "enum", values: ["providers", "models", "branches", "runs", "issues", "workspaces"] }] }),

  // ---- bash-dispatched, modern ----
  cmd("help", "HIDE", "bash", "Show help", "Core", { aliases: ["--help", "-h"], positionals: [{ name: "command", type: "string" }] }),
  cmd("chat", "KEEP", "bash", "Interactive chat with the active provider", "Provider-neutral conversational verb", { positionals: [{ name: "message", type: "string" }] }),
  cmd("edit", "FOLD", "bash", "Make one small scoped edit", "Provider-neutral single-edit verb", { migrate: "loki \"<change>\" --no-pr", positionals: [{ name: "task", type: "string" }] }),
  cmd("diff", "FOLD", "bash", "Show what the last run changed", "Passes extra args to git diff", { migrate: "loki status <run>" }),
  cmd("models", "FOLD", "bash", "Show per-provider model routes", "Provider-neutral model tiers", { migrate: "loki config list" }),
  cmd("setup", "REMOVED", "bash", "Guided first-run setup wizard", "Onboarding gate", { migrate: "Use: loki doctor --fix" }),
  cmd("quick", "FOLD", "bash", "One small task", "Routes to the v10 lean path by default", { migrate: "loki \"<task>\" --no-pr", positionals: [{ name: "task", type: "string" }] }),
  cmd("quickstart", "REMOVED", "bash", "Guided first build", "Onboarding path", { migrate: "Use: loki \"<what you want done>\" in an empty folder", positionals: [{ name: "idea", type: "string" }] }),
  cmd("init", "REMOVED", "bash", "Scaffold from a template", "Templates predate v10", { migrate: "Use: loki \"<idea>\" in an empty folder", flags: [str("-t", "<template>", "Template name")] }),
  cmd("template", "REMOVED", "bash", "Manage PRD templates", "Engine-neutral", { migrate: "Use: loki start \"<one-line goal>\"" }),
  cmd("verify", "KEEP", "bun", "Deterministic PR verification", "One command: the change in this folder, or the signed receipt of a run", { flags: [bool("--fast", "PR-scoped fast verify"), json, dyn("--base", "branches", "Base branch"), str("--repo", "<owner/name>", "With a signed statement file: the repository you expect it to be about"), str("--branch", "<name>", "With a signed statement file: that repository's default branch"), str("--commit", "<sha>", "With a signed statement file: the commit you are about to trust"), { name: "--trusted-root", type: "path", desc: "With a signed statement file: the Sigstore keys to check it with, instead of the public ones" }, LABEL_VERSION_FLAG, { name: "--writers", type: "enum", values: ["1", "2"], desc: "With --label-version 2: how many blind test writers have to agree (default 1)" }], positionals: [{ name: "base", type: "dynamic", dynamic: "branches" }], evidence: suite("engine10-e2e-stub, on the code after 13.12.1: loki verify on the run receipt reads VERIFIED, rc 0") }),
  cmd("keys", "FOLD", "bun", "Receipt-signing keys", "Receipt signing", { migrate: "loki receipt key", subcommands: [sub("export", "Print the public signing key (JWK)")] }),
  cmd("review", "HIDE", "bash", "Standalone code review with quality gates", "Gates are legacy-shaped", { subcommands: [sub("queue", "Open Loki PRs ranked by risk; low-risk passport-verified PRs marked ready", { flags: [json, str("--repo", "<owner/repo>", "Repository"), { name: "--pubkey", type: "path", desc: "Trusted receipt public key" }, bool("--mark", "Apply the loki-ready label")] }), sub("eval", "Measure a reviewer on changes whose outcome is known: build cases from fix commits, run an arm, report recall and noise", { subcommands: [sub("build", "Mine bug and healthy cases from the repository's fix commits", { flags: [str("--repo", "<dir>", "Repository"), str("--out", "<dir>", "Case folder"), str("--max", "<n>", "Commits to read"), str("--healthy", "<n>", "Healthy cases")] }), sub("run", "Review every case N times with one arm (calls the reviewer model)", { flags: [str("--cases", "<dir>", "Case folder"), str("--arm", "<A|B>", "A: Loki's reviewer prompt, B: a plain review prompt"), str("--runs", "<n>", "Runs per case"), str("--repo", "<dir>", "Repository"), str("--out", "<dir>", "Results folder"), str("--model", "<model>", "Reviewer model"), bool("--include-held", "Also review held-back cases")] }), sub("report", "Recall, noise, spread, cost and a grader sample from one or more results folders", { flags: [json, str("--results", "<dir>", "Results folder (repeatable)"), str("--out", "<dir>", "Report folder"), str("--repo", "<dir>", "Repository")] }), sub("propose", "One case for each change of Loki that was taken back (no model call)", { flags: [json, str("--repo", "<dir>", "Repository")] }), sub("confirm", "A person's yes to one case", { positionals: [{ name: "id", type: "string" }], flags: [str("--bug", "<sentence>", "The bug in one sentence"), str("--repo", "<dir>", "Repository"), str("--cases", "<dir>", "Case folder")] }), sub("permit", "A person's permission to use cases in review eval", { positionals: [{ name: "id", type: "string" }], flags: [bool("--all", "Every case that states nothing"), bool("--refuse", "Take permission away"), str("--repo", "<dir>", "Repository"), str("--cases", "<dir>", "Case folder")] })] })] }),
  cmd("dashboard", "FOLD", "bash", "Operations UI server", "Overlaps Control Plane", { migrate: "loki control open", subcommands: [sub("start", "Start"), sub("stop", "Stop"), sub("status", "Status"), sub("url", "Print URL"), sub("open", "Open in browser"), sub("share", "Open this Hub to your network (a sign-in page at a second address), close it again, or show where it is open", { positionals: [{ name: "action", type: "enum", values: ["off", "status"] }], flags: [bool("--phone", "Over https, with a one-time link that signs your phone in as the owner"), str("--port", "<n>", "The network port (default 47822)"), str("--name", "<host>", "Another name people use for this computer; repeat for more"), { name: "--cert", type: "path", desc: "A certificate (PEM) so the connection is encrypted; give --key with it" }, { name: "--key", type: "path", desc: "The certificate's private key (PEM)" }, ...AWAY_FLAGS], evidence: codeOnly("new; shown against a stand-in Hub only, no second computer on a real network") }), sub("service", "Keep the Hub running all the time: install or remove a LaunchAgent (macOS) or a systemd user service (Linux), and print the set-up link", { positionals: [{ name: "action", type: "enum", values: ["install", "uninstall", "status"] }], flags: [bool("--share", "install: also open it to your network")], evidence: codeOnly("new; the unit text only, no unit installed on a real machine") }), sub("link", "Print a new one-time owner link for this computer's Hub, for set-up or when nothing else lets you in", { flags: [bool("--setup", "Land on the set-up page"), bool("--phone", "A link for your phone, once the Hub is open to it (share --phone)")], evidence: codeOnly("new; shown against a stand-in Hub only") }), sub("connect", "Make this computer use the Hub at an address as you (a code, then Connect in the Hub); connect off forgets it", { positionals: [{ name: "address", type: "string" }], evidence: codeOnly("new; shown against a stand-in Hub only") })] }),
  cmd("config", "KEEP", "bash", "Manage configuration", "Mixed legacy keys", { subcommands: [sub("show", "Show config"), sub("list", "List config (alias of show)"), sub("init", "Create config"), sub("edit", "Edit config"), sub("path", "Print config path"), sub("set", "Set a value"), sub("get", "Get a value")] }),
  cmd("mcp", "HIDE", "bun", "Launch the MCP server (stdio)", "Engine-neutral", { flags: [str("--transport", "<stdio|http>", "stdio (default) or loopback http"), port, bool("--read-only", "Offer only the read tools")], subcommands: [sub("lsp", "Language-server grounding server (symbols, references, diagnostics)", { flags: [str("--transport", "<stdio|http>", "stdio (default) or loopback http"), port] }), sub("install", "Register loki-mode in an MCP client config", { flags: [str("--client", "<name>", "claude, cursor, vscode or windsurf"), bool("--project", "Project-level config"), bool("--global", "User-level config"), bool("--print", "Print, write nothing")] })] }),
  cmd("acp", "HIDE", "bun", "Run Loki as an agent inside your editor (Agent Client Protocol); each run ends with VERIFIED, TESTED, NOT PROVEN or FAILED", "Engine-neutral", { evidence: codeOnly("a stub editor drives one stub run to its label; no real editor has driven a real run yet") }),
  cmd("stop", "KEEP", "bash", "Stop now or use --graceful to finish the current stage", "Session control", { flags: [bool("--graceful", "Stop at the next stage boundary (what loki cancel does; loki pause still pauses for loki resume)"), bool("--all", "Stop every loki runner on this machine"), { ...bool("--fleet", "With --all: also stop every runner of this Hub and the boxes of this install"), evidence: codeOnly("a stand-in Hub and stand-in box driver only") }, { ...str("--reason", "<text>", "With --all and --fleet: why, kept in the stop record"), evidence: codeOnly("a stand-in Hub only") }], evidence: suite("cli-entrypoints, on the code after 13.12.1: stop --graceful writes the stage-boundary cancel request (only --graceful)") }),
  cmd("pause", "HIDE", "both", "Pause after the current session", "Session control; Bun writes the Loki 10 run request, bash keeps the legacy PAUSE file"),
  cmd("resume", "FOLD", "both", "Resume a paused or interrupted run", "Session control; Bun clears a Loki 10 pause, bash keeps the legacy resume", { migrate: "loki start" }),
  cmd("cancel", "FOLD", "both", "Cancel the active Loki 10 run at the next stage boundary", "Session control; Loki 10 only", { migrate: "loki stop --graceful" }),
  cmd("why", "REMOVED", "bash", "Explain how the last run ended", "Removed", { migrate: "Use: loki status" }),
  cmd("next", "REMOVED", "bash", "Run the right next step", "Removed", { migrate: "Use: loki status" }),
  cmd("logs", "FOLD", "bash", "Tail recent log output", "Engine-neutral", { migrate: "loki status" }),
  cmd("ship", "REMOVED", "bash", "Ship the verified result", "Delivery", { migrate: "Use: loki deploy" }),
  cmd("deploy", "KEEP", "bun", "Deploy the built product, or put it at a live preview link", "Delivery", { subcommands: [
    sub("environments", "What is in preview, staging and production of each target", { flags: [json] }),
    sub("image", "Sign or import a verified build's image digest for a configured Kubernetes, pipeline, or GitOps target", { positionals: [{ name: "operation", type: "enum", values: ["sign", "import"] }, { name: "file", type: "path" }], flags: [str("--target", "<name>", "Target with a pinned builder key"), str("--commit", "<sha>", "Full Git revision"), str("--sha256", "<digest>", "Receipt hash for signing"), str("--dir", "<path>", "Repository directory")] }),
    sub("controller", "Use `request` for a GitOps observation request or `import FILE` to record the signed observation for the same move. Check `controller_verified` in the reply.", {
      reference: "DEPLOYMENT.md#import-a-gitops-controller-observation",
      positionals: [{ name: "operation", type: "enum", values: ["request", "import"] }, { name: "file", type: "path" }],
      flags: [str("--target", "<name>", "GitOps target"), str("--environment", "<environment>", "Reviewed environment"),
        str("--expected-deploy", "<id>", "Deployment ID you reviewed"), str("--dir", "<path>", "Original repository directory")],
    }),
    sub("payments", "Compare signed payment reports against the approved intake with --expected-outcomes-sha256", { reference: "DEPLOYMENT.md#reconcile-a-payment-batch", positionals: [{ name: "file", type: "path" }], flags: [str("--sender", "<target>", "Sender target"), str("--receiver", "<target>", "Receiver target"), str("--environment", "<environment>", "preview, staging or production (production is compared, not recorded)"), bool("--plan", "Inspect the report paths and boundary"), str("--sha256", "<digest>", "Check the reviewed boundary"), str("--expected-outcomes-sha256", "<digest>", "Pin outcomes from the approved intake"), str("--dir", "<path>", "Repository directory"), json] }),
    sub("expectations", "Calculate the operation and outcome digests for a private intake file", { positionals: [{ name: "file", type: "path" }], flags: [json] }),
    sub("to", "Move a build to preview, staging or production", { positionals: [{ name: "environment", type: "enum", values: ["preview", "staging", "production"] }], flags: [str("--target", "<name>", "A target listed in .loki/policies.json"), str("--commit", "<commit>", "The build (default HEAD)")] }),
    sub("yes", "Say yes to a target, by a named person", { flags: [str("--via", "<text>", "Who said it where, for example slack:U123; then --by must be a named approver in production.approvers"), bool("--withdraw", "Take back your own yes; without --commit, every one of yours for that target and environment")] }),
    sub("program", "Plan, deploy across repositories, monitor a local rehearsal or roll back in reverse", { positionals: [{ name: "program", type: "string" }], flags: [bool("--plan", "Review local evidence without contacting a provider or moving a build"), str("--monitor", "<move>", "Monitor the pinned local preview or staging rehearsal"), str("--samples", "<count>", "Take 1 to 120 samples (default 5)"), str("--interval", "<seconds>", "Wait 1 to 3600 seconds between samples (default 30)"), bool("--auto-rollback", "Allow reversal after two consecutive server errors on the same changed service during monitoring"), str("--sha256", "<digest>", "Pin the signed order and builds"), bool("--require-workspace-digest", "Require the digest on a workspace"), str("--target", "<name>", "A target listed in .loki/policies.json"), str("--environment", "<environment>", "preview, staging or production"), str("--by", "<name>", "Who deploys it"), bool("--rollback", "Take the program back in reverse order"), str("--reason", "<text>", "Why (with --rollback)"), json] }),
    sub("holds", "What a named person must answer for in a change", { flags: [json] }),
    sub("approve", "Answer a hold, as the approver named for it", { positionals: [{ name: "class", type: "enum", values: ["production-data", "sign-in", "payments", "personal-data", "infrastructure", "permissions"] }] }),
    sub("accept", "Accept a held build with a named operator and reason. Requires `--expected-deploy ID` from the deployment you reviewed in `loki deploy environments --json`.", { flags: [str("--target", "<name>", "A target listed in .loki/policies.json"), str("--environment", "<environment>", "preview, staging or production"), str("--expected-deploy", "<id>", "Held deployment ID"), str("--by", "<name>", "Who accepts it"), str("--reason", "<text>", "Why")] }),
    sub("secrets", "Values a deploy needs, kept outside every agent session", { positionals: [{ name: "action", type: "enum", values: ["form", "set", "list", "remove", "run"] }] }),
    sub("plan", "What a deploy would change; it changes nothing", { positionals: [{ name: "environment", type: "enum", values: ["preview", "staging", "production"] }], flags: [str("--target", "<name>", "A target listed in .loki/policies.json"), str("--commit", "<commit>", "The build (default HEAD)"), json] }),
    sub("database", "Create the database of an environment", { positionals: [{ name: "action", type: "enum", values: ["create"] }] }),
    sub("rollback", "Try to restore the previous healthy build. Requires the reviewed `--expected-deploy ID`. If the deployment changed, review the replacement first. GitOps waits for acceptance before reversing pending migrations.", {
      flags: [str("--target", "<name>", "Target to restore"), str("--environment", "<environment>", "Reviewed environment"),
        str("--expected-deploy", "<id>", "Deployment ID you reviewed"), str("--by", "<name>", "Who requested rollback"),
        str("--reason", "<text>", "Why"), str("--classification", "<kind>", "policy, defect or unknown")],
    }),
    sub("incident", "Link an incident to the build that caused it"),
    sub("reconcile-data", "Reopen signed migration results after interrupted acceptance, or review the original SQLite rehearsal state after rollback or automatic reversal. The deployment stays held.", {
      reference: "DEPLOYMENT.md#reconcile-an-uncertain-sqlite-reversal",
      flags: [str("--target", "<name>", "Original target"), str("--environment", "<environment>", "Original environment"),
        str("--expected-deploy", "<id>", "Held rollback ID or, with --automatic, the held deployment ID"),
        bool("--automatic", "Use the held deployment as the migration ID. Omit --migration-deploy"),
        str("--acceptance", "<id>", "Distinct original acceptance when it owned the reversal"),
        str("--migration-deploy", "<id>", "Original migration deployment ID, required unless using --automatic"), str("--by", "<name>", "Permitted operator"),
        str("--reason", "<text>", "Why the operator reviewed this state"), str("--dir", "<path>", "Original repository directory"), json],
    }),
    sub("serving", "Ask the target what serves real requests now. For a production target with numbers or availability, also keeps one reading of each", { flags: [str("--target", "<name>", "Target"), str("--environment", "<environment>", "preview, staging or production"), str("--dir", "<path>", "Repository directory"), json] }),
    sub("recovery", "Turn automatic take-back on or off for a target, by a named approver. With a database it also reverses the release's applied migrations", { flags: [str("--target", "<name>", "Target"), str("--environment", "<environment>", "preview, staging or production"), bool("--on", "Turn it on"), bool("--off", "Turn it off"), str("--by", "<name>", "Who decides"), str("--dir", "<path>", "Repository directory"), json] }),
    sub("history", "Every deploy, check and rollback", { flags: [json] }),
    sub("watch", "Say what looking after this app is doing now, or turn it on or off (asks the Hub)", { positionals: [{ name: "target", type: "string" }], flags: [bool("--on", "Start work for each problem your monitoring reports"), bool("--off", "Stop that")] }),
    sub("previews", "The live previews of this project"),
    sub("down", "Remove a live preview and its database", { positionals: [{ name: "id", type: "string" }] }),
  ] }),
  cmd("import", "REMOVED", "bash", "Import issues or specs", "Spec intake", { migrate: "Use: loki start <ref or file>" }),
  cmd("github", "HIDE", "bash", "GitHub integration", "Integration"),
  cmd("issue", "REMOVED", "bash", "Work an issue", "Issue-mode", { migrate: "Use: loki start owner/repo#N", positionals: [{ name: "ref", type: "dynamic", dynamic: "issues" }] }),
  cmd("ci", "HIDE", "bash", "CI helpers", "Engine-neutral"),
  cmd("modernize", "HIDE", "both", "Move an existing system to a new form in slices, each proven equal to what the old code did", "transform/cli.ts; heal stays a bash command; migrate was removed", {
    evidence: codeOnly("tests/min/transform.sh: made-up systems and stand-in or stub builders; no real system has been moved with a real model yet"), example: 'loki modernize . --to "a Go service" --dry-run',
    flags: [str("--to", "<target>", "What the new code should be, in your words"), bool("--dry-run", "Read and cut the system; run and change nothing"), { name: "--cases", type: "path", desc: "Test inputs of your own, one JSON object per line" }, str("--budget", "<usd>", "Stop before the next step once this is spent"), str("--provider", "<name>", "The agent that writes the new code"), bool("--no-pr", "Open no pull request"), str("--resume", "<id>", "Go on with a transformation"), { ...bool("--assess", "Read the system and say what could move, in what order; change nothing"), evidence: codeOnly("stand-in only, not run") }, json],
    subcommands: [
      sub("capture", "Record the old behaviour and stop there"),
      { ...sub("edge", "Record the old system's answers at its edge and replay them against the new one: record, replay, show", { positionals: [{ name: "action", type: "enum", values: ["record", "replay", "show"] }], flags: [str("--old", "<address>", "record: the old system's address"), str("--port", "<n>", "record: the port to listen on"), str("--new", "<address>", "replay: the new system's address")] }), evidence: codeOnly("stand-in only, not run") },
      sub("status", "Each slice: its tests, its result, where its new code runs", { flags: [json] }),
      sub("prove", "Check a slice's new code written on any branch", { flags: [str("--from", "<ref>", "The branch or commit that holds it")] }),
      sub("cutover", "Switch a proven slice to its new code on one deploy target", { flags: [str("--target", "<target>", "preview, staging, production or live"), str("--yes", "<target>", "The yes for that target, without a question")] }),
      sub("rollback", "The old code runs again on that target", { flags: [str("--target", "<target>", "preview, staging, production or live"), str("--yes", "<target>", "The yes for that target, without a question")] }),
      sub("unit", "One slice of a GitHub repository, in a checkout of its own (what a trigger server starts)"),
    ],
  }),
  cmd("share", "REMOVED", "bash", "Share a run", "Engine-neutral", { migrate: "Use: loki receipt share <run id>" }),
  cmd("assets", "REMOVED", "bash", "Export team assets", "Engine-neutral", { migrate: "Use: loki chat", subcommands: [sub("export", "Export shareable assets", { positionals: [{ name: "file", type: "path" }] })] }),
  cmd("export", "FOLD", "bash", "Export session data", "Duplicates report export", { migrate: "loki report export", flags: [bool("--sarif", "Write findings.sarif for a run (SARIF 2.1.0)")] }),
  cmd("notify", "REMOVED", "bash", "Notifications", "Removed", { migrate: "Notices of a run need no command; loki doctor --parts names the channels, loki control notify test sends a test notice" }),
  cmd("tour", "HIDE", "both", "Check a receipt, rehearse local delivery (--delivery) or try a tiny real task (--live)", "Onboarding: step 3 of the first-hour page (#923)", { flags: [bool("--delivery", "Rehearse the fixed store change with local Git and a simulated code host"), bool("--live", "Fix a tiny bug in a temporary repository on your provider; it asks before it spends")] }),
  cmd("wow", "REMOVED", "bash", "Tiny real task, or the offline sample", "Onboarding: loki tour --live", { migrate: "Use: loki tour --live" }),
  cmd("try", "REMOVED", "bash", "Try Loki on a public repo in a temp clone, keep only the receipt", "Onboarding: never touches your checkout", { migrate: "Use: loki start <repo url> --no-pr from a fresh clone", flags: [bool("--dry-run", "Clone, print the clone path, task and estimate, no model call"), str("--provider", "<name>", "claude or opencode"), str("--max-cost", "<usd>", "Hard per-run cap in USD (default 2)")], positionals: [{ name: "url", type: "string" }] }),
  cmd("factory", "REMOVED", "bash", "loki start with the autonomy policy printed", "propose, execute, operate unchanged", { migrate: "Use: loki start -v" }),
  cmd("welcome", "REMOVED", "bash", "First-run opener", "Onboarding", { migrate: "Use: loki doctor" }),
  cmd("onboard", "HIDE", "both", "Inspect the current folder without running its code. Use org to scan repositories or pr to propose setup.", "Local stack and test hints, organization scan and opt-in setup pull request", { flags: [json], subcommands: [{ ...sub("org", "Read an owner's repositories and say which are ready, which are not yet and why", { positionals: [{ name: "owner", type: "string" }], flags: [json, str("--only", "<a,b>", "Only these repositories"), str("--stop", "<owner/name>", "Ask the Hub to stop the scan reading that repository")] }), evidence: codeOnly("stand-in only, not run") }, sub("pr", "Open one pull request adding loki.yaml (knowledge writing, receipt comment, early draft) and a CODEOWNERS line for .loki-knowledge/", { flags: [bool("--dry-run", "Print the files and the pull request text; change nothing"), bool("--require", "Change nothing when the sign-in is known to reach further than this repository")] }), sub("access", "Say how far the code host sign-in reaches for one repository", { positionals: [{ name: "owner/repo", type: "string" }], flags: [json, bool("--require", "Exit 2 when the sign-in is known to reach further than the repository")] })] }),
  cmd("setup-skill", "FOLD", "bash", "Install the skill symlinks", "Setup", { migrate: "loki doctor --fix" }),
  cmd("self-update", "HIDE", "bash", "Update Loki", "Maintenance", { aliases: ["self_update", "update"] }),
  cmd("remote", "REMOVED", "bash", "Remote session", "Engine-neutral", { migrate: "Use: loki status", aliases: ["rc"] }),
  cmd("cockpit", "REMOVED", "bash", "Live multi-repo cockpit", "Engine-neutral", { migrate: "Use: loki control serve" }),
  cmd("code", "REMOVED", "bash", "Code intelligence", "Overlaps wiki", { migrate: "Use: loki chat" }),
  cmd("context", "REMOVED", "bash", "Cross-project context", "Engine-neutral", { migrate: "Use: loki chat", aliases: ["ctx"] }),
  cmd("secrets", "HIDE", "bash", "Secrets handling", "Security"),
  cmd("api", "REMOVED", "bash", "Dashboard HTTP API", "Engine-neutral", { migrate: "Use: loki control serve, loki control stop or loki control status" }),
  cmd("sandbox", "HIDE", "bash", "Docker sandbox", "Isolation"),
  cmd("docker", "HIDE", "bash", "Docker helpers", "Isolation"),
  cmd("web", "REMOVED", "bash", "Web UI", "Overlaps Control Plane UI", { migrate: "Use: loki control serve" }),
  cmd("preview", "FOLD", "bash", "Preview the built app", "Delivery", { migrate: "loki deploy" }),
  cmd("telemetry", "HIDE", "bash", "Telemetry controls", "Privacy surface; no config key replaces it yet", { aliases: ["otel"] }),
  cmd("explain", "REMOVED", "bash", "Explain code", "Knowledge", { migrate: "Use: loki chat" }),
  cmd("docs", "REMOVED", "bash", "Open docs", "Removed", { migrate: 'Use: loki wiki generate, or loki start "write the docs for <path>"' }),
  cmd("test", "REMOVED", "bash", "Run project tests", "Removed", { migrate: "It wrote test stubs for the removed legacy loop; use: loki start \"add tests for <path>\"" }),
  cmd("voice", "REMOVED", "bash", "Voice input", "Experimental", { migrate: "Use: loki start" }),
  cmd("own", "FOLD", "bash", "Hand off ownership", "Legacy handoff", { migrate: "loki chat", aliases: ["handoff"] }),
  cmd("secure", "REMOVED", "bash", "Security scan", "Security", { migrate: "Use: loki doctor" }),
  cmd("compliance", "HIDE", "bash", "Compliance reports", "Enterprise"),
  cmd("enterprise", "HIDE", "bash", "Enterprise features", "Enterprise"),
  cmd("projects", "FOLD", "bash", "Project registry", "Engine-neutral", { migrate: "loki control serve" }),
  cmd("audit", "HIDE", "bash", "Export who or what started each run and what was done through the Hub", "Enterprise", { subcommands: [
    sub("export", "Export Hub actions or compare outbound decisions to an independent log", { flags: [
      str("--since", "<ISO_DATE>", "Start of the export window"), str("--until", "<ISO_DATE>", "End of the comparison window"),
      str("--format", "<jsonl|csv>", "Format for Hub actions"), str("--org", "<ID>", "Organization to export"), dbFlag,
      bool("--outbound", "Read local worker network decisions"), str("--network-log", "<FILE>", "Independent observations"),
      str("--allowlist", "<FILE>", "Approved destinations for this organization"),
    ] }),
  ] }),
  cmd("cost", "HIDE", "bash", "Cost report", "Spend so far; loki start --dry-run quotes a run, it does not report spend"),
  cmd("metrics", "HIDE", "bun", "The six numbers of Montrics: delivered, still standing, waiting, not delivered, time to delivered, cost per delivered piece", "The one reader of the measure table; the Hub page, the API and the CSV count the same rows", {
    flags: [json, bool("--csv", "Print the figures as CSV"), str("--from", "<day>", "First day, YYYY-MM-DD (UTC)"), str("--to", "<day>", "Last day, YYYY-MM-DD (UTC, included)"), str("--days", "<n>", "The last n days (default 30)"), str("--repo", "<owner/name>", "Only this repository"), { name: "--by", type: "enum", values: ["model"], desc: "Split the figures by model", evidence: codeOnly("stand-in only, not run") }, { ...str("--kind", "<kind>", "With --by model: only this kind of change"), evidence: codeOnly("stand-in only, not run") }, { ...bool("--agents", "With --by model: print one Claude Code agent for each kind of change where the record chose a model"), evidence: codeOnly("stand-in only, not run") }, { ...bool("--write", "With --agents: write them under .claude/agents/, replacing only files Loki wrote"), evidence: codeOnly("stand-in only, not run") }],
    subcommands: [sub("prometheus", "Print the Hub's Prometheus text (GET /v1/metrics)")] }),
  cmd("sentrux", "REMOVED", "bash", "Architecture sensor", "Legacy gate input", { migrate: "Use: loki start" }),
  cmd("magic", "HIDE", "bash", "Magic modules", "Legacy UI generator"),

  // ---- legacy-flow entries: no subtree (HIDE, FOLD or REMOVED per docs/CLI-INVENTORY.md) ----
  cmd("estimate", "FOLD", "bun", "Cost estimate for a PRD", "Estimates the legacy PRD flow", { migrate: "loki start <PRD> --dry-run" }),
  cmd("plan", "FOLD", "bash", "Dry-run PRD analysis", "Legacy PRD flow", { migrate: "loki start <PRD> --dry-run" }),
  cmd("grill", "FOLD", "bash", "Spec interrogation", "Legacy PRD flow", { migrate: "loki start <PRD> --dry-run" }),
  cmd("spec", "FOLD", "bash", "Living-spec drift", "Legacy PRD flow", { migrate: "loki start <PRD> --dry-run" }),
  cmd("backlog", "FOLD", "bash", "Run matching issues in parallel", "Drives legacy RARV per issue", { migrate: "LOKI_START_PARALLEL=K loki start owner/repo --label L" }),
  cmd("workspace", "HIDE", "bun", "Multi-repo workspace runs", "Control Plane spawns workspace run; users get it via start --workspace"),
  cmd("council", "REMOVED", "bash", "Completion council", "Legacy RARV gate", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("compound", "REMOVED", "bash", "Compound-learning pipeline", "Legacy memory pipeline", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("cluster", "REMOVED", "bash", "Cluster mode", "Legacy RARV", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("optimize", "REMOVED", "bash", "Optimize loop", "Legacy RARV", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("ultracode", "REMOVED", "bash", "Claude Dynamic Workflow run", "Legacy Claude-only", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("monitor", "REMOVED", "bash", "Monitor a legacy run", "Legacy engine state", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("watch", "REMOVED", "bash", "Rerun on PRD change", "PRD flow", { migrate: "Rerun with: loki start <PRD>" }),
  cmd("watchdog", "REMOVED", "bash", "Legacy run watchdog", "Legacy engine", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("cleanup", "REMOVED", "bash", "Kill orphaned processes", "Legacy run.sh orphans", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("state", "REMOVED", "bash", "Legacy state store", "Removed", { migrate: "It read a store that nothing writes; use: loki status" }),
  cmd("agent", "FOLD", "bash", "Legacy agent types", "Legacy engine", { migrate: "loki start \"<goal>\"" }),
  cmd("agents", "HIDE", "bash", "User-configurable child agents (.loki/agents)", "Custom child agents are still read by reviewers"),
  cmd("trigger", "HIDE", "bash", "Event triggers", "Event automation server (FR03 extends it)"),
  cmd("failover", "REMOVED", "bash", "Provider failover", "Removed", { migrate: "It configured the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("reset", "REMOVED", "bash", "Reset legacy state", "Legacy engine", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("merge", "HIDE", "bash", "Gated PR merge queue (pr, watch, run); policy: which VERIFIED changes may merge without a reviewer; also merges parallel worktrees", "Control Plane merge list and run; policy is answered by Bun", { subcommands: [sub("policy", "Which VERIFIED changes may merge without a reviewer", { flags: [
    str("--github-app-id", "<N>", "App responsible for merge policy"), str("--queue-branch", "<BRANCH>", "Restrict approval to this merge queue"),
    str("--queue-policy-source", "<external|worker>", "Who evaluates the combined GitHub policy status"), str("--queue-check-app-id", "<N>", "App responsible for Loki verify"), str("--queue-public-key", "<HEX>", "Public key for independent queue evidence"),
  ], positionals: [{ name: "action", type: "enum", values: ["allow", "none", "take-back", "check", "rule", "log"] }] })] }),
  cmd("journeys", "HIDE", "bun", "The journeys of this repository that a person confirmed: list, propose, confirm, remove, check", "What a change must keep working before it merges without a reviewer", { flags: [json], subcommands: [
    sub("list", "Each journey, whether it is confirmed and what its check last showed"),
    sub("propose", "Not built yet: propose journeys for a person to confirm"),
    sub("confirm", "Confirm a journey (a person only)", { flags: [str("--by", "<name>", "Who confirms it")], positionals: [{ name: "id", type: "string" }] }),
    sub("remove", "Remove a journey (a person only)", { flags: [str("--by", "<name>", "Who removes it")], positionals: [{ name: "id", type: "string" }] }),
    sub("check", "Run the checks of the journeys", { flags: [str("--at", "<commit|live>", "The commit, or what is live"), str("--url", "<address>", "The running app to check")] }),
  ], evidence: codeOnly("stand-ins only; no real account, cluster or chat workspace") }),
  cmd("deliver", "HIDE", "bun", "Carry this repository's changes from pull request to live: on, off, status, step, undo, wrong-call, arm, disarm", "Delivery under journeys a person confirmed", { flags: [json], subcommands: [
    sub("on", "Turn delivery on (a person only)", { flags: [str("--by", "<name>", "Who turns it on"), str("--target", "<name>", "A deploy target from the policy file; repeat for more"), str("--until", "<date>", "When it ends"), str("--limit-usd", "<usd>", "The most it may spend (default: not set)")] }),
    sub("off", "Turn delivery off and disarm every armed merge", { flags: [str("--by", "<name>", "Who turns it off"), str("--why", "<text>", "Why")] }),
    sub("status", "Whether delivery is on and where each change is"),
    sub("step", "Move each change on by at most one step"),
    sub("undo", "Undo one step of one change", { flags: [str("--by", "<name>", "Who undoes it")], positionals: [{ name: "change", type: "string" }, { name: "step", type: "string" }] }),
    sub("wrong-call", "Say that taking a change back was a wrong call", { flags: [str("--by", "<name>", "Who says so")], positionals: [{ name: "change", type: "string" }] }),
    sub("arm", "Merge this one change when the rules of the branch pass (a person only)", { flags: [str("--head", "<sha>", "The commit the yes is for (required)"), str("--by", "<name>", "Who says yes")], positionals: [{ name: "change", type: "string" }] }),
    sub("disarm", "Take that yes back before the change is merged (a person only)", { flags: [str("--by", "<name>", "Who takes it back")], positionals: [{ name: "change", type: "string" }] }),
  ], evidence: codeOnly("stand-ins only; no real account, cluster or chat workspace") }),
  cmd("policy", "HIDE", "bash", "Policy decisions: check an action, approve a decision that requires approval, list approvals and decisions", "Enterprise policy engine (src/policies/check.js)"),
  cmd("heal", "HIDE", "bash", "Legacy healing", "Referenced by docs; no engine10 consumer verified"),
  cmd("migrate", "REMOVED", "bash", "Legacy migration", "Superseded by modernize", { migrate: 'Use: loki modernize <repo> --to "<target>"' }),
  cmd("dogfood", "REMOVED", "bash", "Dogfood run", "Legacy engine", { migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("steer", "HIDE", "bash", "Nudge a running build", "Session control"),
  cmd("outcomes", "HIDE", "bash", "The Control Plane accuracy ledger (LOKI_OUTCOMES_SOURCE=control) and its owner corrections; canary {plan,record,evaluate,receipt,verify}", "The local ledger is replaced by report scorecard"),
  cmd("worktree", "REMOVED", "bash", "Worktree management", "Legacy parallel mode", { aliases: ["wt"], migrate: "It drove the removed legacy loop; use: loki start \"<goal>\"" }),
  cmd("checkpoint", "REMOVED", "bash", "Legacy checkpoints", "Legacy engine", { aliases: ["cp"], migrate: "Use: loki rollback list, then loki rollback to <id>. To undo a run: loki undo <run-id> --plan" }),
  cmd("analyze", "REMOVED", "bash", "Codebase analysis", "Legacy analyze flow", { migrate: "Use: loki start \"<goal>\"" }),
  cmd("demo", "REMOVED", "bash", "Build the sample todo app", "Legacy engine demo", { migrate: "Use: loki tour" }),

  // ---- deprecated aliases ----
  cmd("run", "REMOVED", "bash", "Deprecated alias of start", "Alias; use start", { migrate: "Use: loki start with the same arguments" }),
  cmd("trust-metrics", "REMOVED", "bash", "Trust-layer metrics from the removed legacy loop's event log", "Nothing writes its sources since the legacy loop was removed", { migrate: "Use: loki status --json" }),
  cmd("trust", "REMOVED", "bash", "The record of each kind of change, now in merge policy", "One policy decides what may merge without a reviewer", { migrate: "Use: loki merge policy, which shows the record of each kind of change" }),
  cmd("legacy", "REMOVED", "bash", "Run the engine before Loki 10", "There is one engine since 11.0.0", { migrate: "There is one engine now; use: loki start \"<goal>\"" }),
  cmd("bench", "REMOVED", "bash", "Benchmarks", "It ended in a refusal", { migrate: "Use: loki report scorecard" }),
  cmd("syslog", "REMOVED", "bash", "System log forwarding", "It printed success without sending", { migrate: "Use: loki audit stream add NAME --to syslog+tls://HOST:PORT" }),
  cmd("serve", "REMOVED", "bash", "Deprecated alias of api start", "Alias; use api start", { migrate: "Use: loki control serve" }),
  cmd("open", "REMOVED", "bash", "Deprecated alias of dashboard open", "Alias; use dashboard open", { migrate: "Use: loki control serve" }),
];

/** Hub parts and documented features with their evidence (#777). The Hub page "What is real today" reads this list (hub rows in
 *  ui/src/lib/real.ts); state is the release state: live (released and on), prev (released, off until the switch in `behind` is
 *  set), none (not built). A suite basis names the tree its log ran on. Preview switch names are the ones the code reads
 *  (queue.ts queueOn, tenancy.ts tenancyOn, serve.ts LOKI_CP_ACCURACY, outbox.ts outboxOn). */
export type FeatureState = "live" | "prev" | "none";
export interface FeatureSpec { part: string; surface: "hub" | "feature"; state: FeatureState; behind: string; evidence: Evidence }
const CONTROL_UI = suite("the Hub's own tests, on the code after 13.12.1");
const START_TESTS = suite("Loki's own tests of a start, on the code after 13.12.1");
const NOT_BUILT = codeOnly("not built");
const RUNNER_STUB = codeOnly("Unproven on a real goal. Shown by control-ui with real processes and a stub model; no goal has been left on a runner for 48 hours and the container image was not run");
const ENTRY_STUB = codeOnly("Unproven with a real workspace. Shown by control-ui and adapters against stub chat and tracker servers and a stub model");
const hub = (part: string, state: FeatureState, behind: string, evidence: Evidence): FeatureSpec => ({ part, surface: "hub", state, behind, evidence });
const feat = (part: string, behind: string, evidence: Evidence, state: FeatureState = "live"): FeatureSpec => ({ part, surface: "feature", state, behind, evidence });
export const FEATURES: readonly FeatureSpec[] = [
  feat("A line that names a number is met only when Loki measured it, several times, on the code before and after the change", "the Number lines of the plan card, the receipt, the pull request and the end of a run; LOKI_E10_GAUGE_RUNS", codeOnly("unproven: stub legs only, not run yet; no real run has measured a number")),
  feat("A run whose folder is gone, or that a runner made, is still read, checked, published and marked ready from the Hub", "the run's page, Changes and Delivery in the Hub; a runner sends the receipt, log and app proof after its pictures", codeOnly("unproven: stub legs only, not run yet; no real pull request was opened or marked ready through Loki's own copy, and no real runner's receipt was checked on a Hub")),
  feat("A receipt sealed with the key of a runner the owner trusted is checked by the Hub, and the page says whose key sealed it", "the receipt card on a run's page in the Hub", codeOnly("unproven: stub legs only, not run yet; no real runner's receipt has been checked this way")),
  feat("A person allows one host for one repository, with a reason and an end, and takes it back", "Allow beside a refused host on the run's page and on a paused run's card in the Hub; sessions in a container", codeOnly("unproven: stub legs only, not run yet; no real session has reached a host allowed this way")),
  feat("A run that stopped on its cost limit, on the strongest model it was allowed or on a failed model session goes on from its card", "Start it again, with a new limit or a stronger model, in Needs you", codeOnly("unproven: stub legs only, not run yet; no real run was started again this way")),
  feat("A note a person agreed to is kept for the repository and said once to every session of a later run", "loki lessons approve; Yes, later runs may read it, in the Hub", codeOnly("unproven: stub legs only, not run yet; no real run has been told a note")),
  feat("Work a restart of the computer cut off goes on by itself", "the switch Go on after a restart, off until a person turns it on", codeOnly("unproven: stub legs only, not run yet; no computer was restarted")),
  feat("A run with no time or dollar cap waits while its model provider cannot be reached, then goes on in the same session", "on for the claude provider; a capped run ends as before", codeOnly("unproven: stub legs with a counting clock only, not run yet; no real connection was lost")),
  feat("The Hub says why a run waits for its provider and when it goes on", "Work, the run's own page, Montrics and Runners in the Hub", codeOnly("unproven: stub legs only, not run yet; no real run has waited under it")),
  feat("A session is told how long each known command took in Loki's own run on the same commit", "the repository commands and the repo card in the brief", codeOnly("unproven: stub legs only, not run yet; no real session has read a time")),
  feat("A change carried from pull request to live under journeys a person confirmed", "loki journeys; loki deliver on --by NAME", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("A change across repositories deployed in its order and rolled back in reverse", "loki deploy program <id> --target T --environment E; --rollback", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("Time to change a line of the plan before the build, without a terminal", "LOKI_PLAN_WAIT; GET and POST /v1/programs/:id/plan; loki answer --text", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("Text search built in, under one contract with zoekt", "loki knowledge find; knowledge/text_search.ts", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("Secrets kept in a file, the system keychain, Kubernetes or a company vault, and handed to checks as test values", "LOKI_SECRET_STORE; loki deploy secrets", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("Kubernetes and Postgres as the default deploy target and database", ".loki/policies.json production.targets[].provider", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("A yes for one deploy target from chat, by a named approver", "approve deploy <target> <environment>", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("Stop one goal from the command line", "loki control stop --goal <id> [--fleet]", codeOnly("stand-ins only; no real account, cluster or chat workspace")),
  feat("One stop for every runner", "loki control stop --fleet, POST /v1/stop", codeOnly("a stand-in Hub and stand-in box driver; no real cluster or Docker")),
  feat("Where a run's box lives: container or Kubernetes", "LOKI_BOX_DRIVER", codeOnly("a stand-in driver and stand-in cluster; no real Docker or cluster")),
  feat("A session runs in a box made through the container driver", "LOKI_BOX_DRIVER=container", codeOnly("a stand-in container driver; no real container daemon")),
  feat("Checkpoints kept off the machine, scanned first", "LOKI_CHECKPOINT_STORE", codeOnly("a folder store and a stand-in S3 client; no real bucket")),
  feat("Five endings: done, failed, not now, held, unknown", "loki queue work, loki queue unhold", codeOnly("a stub Hub; no real queue worker run")),
  feat("Comments, labels, replies, deploys, pushes, pull requests, statuses and the issue comment are recorded before and after they are sent", "<run folder>/actions.jsonl", codeOnly("a stand-in send and a stub gh; no real repository")),
  feat("Four wall probes from every new box", "<run folder>/box.jsonl", codeOnly("a stand-in box driver; no real wall measured")),
  feat("Stop drill with three stand-in runners", "tests/min/fixtures/stop-drill.ts", codeOnly("three stand-in runners; no real cluster")),
  feat("What the cluster offers (loki doctor --cluster)", "loki doctor --cluster", codeOnly("a stand-in cluster; no real cluster read")),
  feat("Where the code lives, where apps go, databases, where keys are kept and where you are told are replaceable parts", "loki doctor --parts; loki control notify test", codeOnly("stand-ins only; no real system")),
  feat("A recurring job is a file of the repository, started by the Hub once a person turned it on", "loki/jobs/<name>.json; loki control jobs list", codeOnly("a stand-in clock and stand-in start; no recurring job has run on a real schedule")),
  feat("A change to look at: the Hub shows the reading of a run's risk and takes a person's wrong call", "GET /v1/needs, POST /v1/needs/wrong-call", codeOnly("made-up readings only; no real run was read")),
  feat("Open your app, see the deploy plan and move a build from the Hub", "GET /v1/ship/plan, POST /v1/ship/to", codeOnly("a stand-in deploy target; no real deploy")),
  feat("One notice per question, in the channels a person chose, with the next channel on a failure", "loki control notify test; GET and PUT /v1/notices/choice", codeOnly("a stand-in receiver; no real system")),
  feat("Model endpoints are checked for tool calls (loki doctor --model)", "loki doctor --model", codeOnly("a stand-in endpoint; no real system")),
  feat("Which repositories of an organisation are ready for Loki", "loki onboard org <owner>", codeOnly("stand-in only, not run")),
  feat("Work asked for and followed from a chat thread", "loki control chat; POST /v1/chat/in/:adapter", codeOnly("stand-in only, not run")),
  feat("Kept changes and cost by model, and a model chosen from them", "loki metrics --by model", codeOnly("stand-in only, not run")),
  feat("Saved ways of doing a piece of work, run again", "loki control playbooks", codeOnly("stand-in only, not run")),
  feat("Findings of other scanners brought in and fixed", "loki control holes import", codeOnly("stand-in only, not run")),
  feat("Company tools a run may call, each allowed or refused", "loki control tools", codeOnly("stand-in only, not run")),
  feat("Signals from other systems turned into proposals a person decides", "loki control signals", codeOnly("stand-in only, not run")),
  feat("Errors, alerts and slow signals of one cause as one incident with its likely change, to take back or repair", "loki control signals", codeOnly("stand-in only, not run")),
  feat("What stands in the way of moving a system, and in what order", "loki modernize <repo> --assess", codeOnly("stand-in only, not run")),
  feat("A book of a repository kept from its code", "loki control book", codeOnly("stand-in only, not run")),
  feat("The chapters of the book that are older than the code are named, and one press writes only those", "Write the older chapters, on the book page in the Hub; loki control book make --older", codeOnly("stand-in only, not run")),
  feat("A book another Hub is writing says so, and is written on here only after a person takes it over", "Take over the writing, on the book page in the Hub; loki control book make --take-over", codeOnly("unproven: stand-in model only, not run yet; no two real Hubs have shared one store")),
  feat("The book written in the language of the documents", "Language of the book, on the book page in the Hub; loki control book make --language documents", codeOnly("stand-in only, not run")),
  feat("The book costs less: the builder's model writes it, each chapter reads its own kinds of files, and with an API key the shared part is sent through the prompt cache", "automatic when a book is written", codeOnly("the expected cost is calculated; no real model has written a book this way")),
  feat("Work asked for by another agent over A2A", "loki control a2a; POST /v1/a2a", codeOnly("stand-in only, not run")),
  feat("A set-up environment saved and started again", "loki control env", codeOnly("stand-in only, not run")),
  feat("Work that would collide waits its turn", "loki control train list", codeOnly("stand-in only, not run")),
  feat("One first piece of work proposed on Start here, with what finished runs took", "Start here in the Hub; GET /v1/backlog first; a person presses Start", codeOnly("unproven: stub legs only, not run yet; no real issue was started this way")),
  feat("The open issues of a repository sorted into groups", "loki control backlog", codeOnly("stand-in only, not run")),
  feat("A preview you point at to say what to change", "loki control preview", codeOnly("stand-in only, not run")),
  feat("See it on the work page: each page and each web answer a change touched, before and after, and a remark under each", "the Hub, a piece of work, first tab", codeOnly("not run")),
  feat("Before and after pictures of a changed page with a browser of this computer; the repository needs no browser tool for them", "loki start; LOKI_BROWSER", codeOnly("unproven: guard rows only, not run yet; no picture has been taken with a real browser")),
  feat("See it lists each checked acceptance line with its steps, its pictures, what it did before the change and what the look cost", "the Hub, a piece of work, first tab", codeOnly("unproven: guard rows only, not run yet")),
  feat("A person checks a finished run in its running app from the Hub, sees what earlier checks cost, and stops it", "See it on the work page; POST and DELETE /v1/runs/:source/:run/app-proof/run", codeOnly("unproven: guard rows only, not run yet; no real check was started this way")),
  feat("A runner checks the app of a run it built when a person asks in the Hub, and sends the lines and their pictures", "loki runner start; See it on the work page", codeOnly("unproven: a stand-in only, not run yet; no real runner has done one")),
  feat("Pictures and answers of a run reach every signed-in person who may see its repository", "GET /v1/runs/:source/:run/seen", codeOnly("not run")),
  feat("One press opens a change running on the Hub's computer, one press stops it, and a remark goes on with the same pull request", "PUT /v1/preview; Preview pointing in Settings", codeOnly("stand-in only, not run")),
  feat("A preview starts one commit from a clean copy, with its own new database and no key", "loki control preview up", codeOnly("not run")),
  feat("Every run writes a record of what there is to see, or one sentence that says why there is nothing", "loki start; before_after/seen.json in the run folder", codeOnly("not run")),
  feat("A runner sends the pictures and answers of its run to the Hub", "loki runner start", codeOnly("a stand-in Hub only, not run")),
  feat("What your repositories are built on, held to standing rules", "loki control estate", codeOnly("stand-in only, not run")),
  feat("A monthly money pool per team", "loki control teams", codeOnly("stand-in only, not run")),
  feat("A number read before and after a change", "loki control numbers", codeOnly("stand-in only, not run")),
  feat("This Hub's events sent to another system", "loki control events", codeOnly("stand-in only, not run")),
  feat("The old system's answers recorded and replayed against the new one", "loki modernize edge", codeOnly("stand-in only, not run")),
  feat("Kept changes and cost by model for each kind of change", "loki metrics --by model --kind", codeOnly("stand-in only, not run")),
  feat("A conversation with Loki inside the Hub that can start the work it names", "Talk in the Hub; POST /v1/talk", codeOnly("not run")),
  feat("A notice on a phone or browser when something waits on you", "GET /v1/push, PUT /v1/push/subs", codeOnly("not run")),
  feat("The Hub reached from outside your network through a program you choose", "loki dashboard share --away", codeOnly("not run")),
  feat("The set-up environment a run made, kept by itself for the next one", "loki control env keep", codeOnly("not run")),
  feat("Ready issues started by themselves, up to a number a day", "loki control backlog take", codeOnly("not run")),
  feat("A standing rule started as one change in every repository it covers", "loki control estate start", codeOnly("not run")),
  feat("Waiting changes accepted together after reading their titles", "POST /v1/needs/accept-group", codeOnly("not run")),
  feat("Loki's open changes updated on the main branch by themselves", "the switch keep_up", codeOnly("not run")),
  feat("A company's own step asked about each open change, able to hold it", "loki control events stations", codeOnly("not run")),
  feat("The Hub's store copied to a file and put back", "loki control backup; loki control restore", codeOnly("not run")),
  feat("The parts that fit you turned on after one yes, and put back", "loki control setup; POST /v1/switches/setup", codeOnly("not run")),
  feat("Parts of Connections in four groups, found by name", "Settings, Connections in the Hub", codeOnly("not run")),
  feat("A member's answer on the issue continues work that waits on a question", "a comment on the issue; GET /v1/backlog/answers", codeOnly("not run")),
  feat("What reviewers wrote on Loki's merged or closed pull requests, proposed as notes", "the Knowledge tab of a repository; GET /v1/learning", codeOnly("not run")),
  feat("Talk and Ask answered on a Hub with a database server, with a reason when they cannot be", "Talk and Ask in the Hub; POST /v1/talk", codeOnly("not run")),
  feat("An environment kept by a runner that holds only a run token shown in the Hub's list", "PUT /v1/envs; loki control env list", codeOnly("not run")),
  feat("The goals list shown at once from the last read, with its age", "GET /v1/programs", codeOnly("not run")),
  feat("Text that follows the text size of a phone or browser", "the Hub", codeOnly("not run")),
  feat("A cost that was not measured said the same way on every page", "the Hub", codeOnly("not run")),
  feat("A notice when a change was taken back from production", "PUT /v1/notices/choice", codeOnly("stand-ins only, not run")),
  feat("A repair of a taken back change started by a person", "POST /v1/ship/delivery/repair", codeOnly("stand-ins only, not run")),
  feat("Notes that wait shown in Needs you, with a yes and a no", "GET /v1/needs; POST /v1/learning/reviews/:id/drop", codeOnly("not run")),
  feat("A version rule opens its change by itself when a repository falls below it", "the switch estate", codeOnly("not run")),
  feat("The first scan of a new repository asked for by the rule for known holes", "PUT /v1/holes/rule with scan_new", codeOnly("stand-ins only, not run")),
  feat("The versions of a checkout sent with its scan for known holes", "loki control holes scan", codeOnly("stand-ins only, not run")),
  feat("A number read after every change that goes live", "POST /v1/numbers/:id/every", codeOnly("stand-ins only, not run")),
  // ---- Hub parts ----
  hub("Runs, labels, acceptance lines, proof, cost and signed receipts", "live", "GET /v1/runs, /v1/runs/:source/:run", CONTROL_UI),
  hub("Live progress of a run", "live", "GET /v1/runs/:source/:run/events, /v1/runs/:source/:run/stream", CONTROL_UI),
  hub("Stop, retry and answer a question from a run's page", "live", "POST /v1/runs/:source/:run/stop, /retry, /answer", CONTROL_UI),
  hub("Start new work", "live", "POST /v1/start", CONTROL_UI),
  hub("Start several open issues of a repository from its page", "live", "GET /v1/repos/issues, POST /v1/repos/start-issues", CONTROL_UI),
  hub("See the contract before spending, then start with it", "live", "POST /v1/contract, /v1/contract/:id/start (loki start --dry-run --json; loopback bind)", CONTROL_UI),
  hub("One row per piece of work, earlier attempts folded in", "live", "GET /v1/work", CONTROL_UI),
  hub("Loki commands recorded as runs kept out of the work list", "live", "GET /v1/work (hidden)", CONTROL_UI),
  hub("What holds a label, with each named file's change", "live", "GET /v1/runs/:source/:run/checks", CONTROL_UI),
  hub("Whether a run's branch merges into its target", "live", "merge in GET /v1/runs/:source/:run", CONTROL_UI),
  hub("Runner registry: kind, version and version behind, running and capacity, last heard, live, quiet or gone", "live", "GET /v1/runners, POST /v1/runners/report, DELETE /v1/runners/:id", CONTROL_UI),
  hub("Decide each open item of a TESTED run, then mark the pull request ready", "live", "GET and POST /v1/runs/:source/:run/decisions, POST /v1/runs/:source/:run/ready (ready: loopback bind)", CONTROL_UI),
  hub("Tell a running run something, or stop it after its current step", "live", "POST /v1/runs/:source/:run/steer, /stop-after-step (loopback bind)", CONTROL_UI),
  hub("A remark made too late for a run is kept, and becomes the next change by a person's press once the run has ended", "live", "POST /v1/runs/:source/:run/steer, /steer/:id/start, /steer/:id/drop (loopback bind)", codeOnly("New. No real remark has been kept or started yet.")),
  hub("Practice on past work on a repository's About tab: the last result, a start in two presses with the price in sight, and Stop", "live", "GET and POST /v1/repo/practice, POST /v1/repo/practice/stop", codeOnly("New. Nobody has started a practice from the Hub yet.")),
  hub("How Loki read a request, one line a point, with one press to correct a line while the run can still take it", "live", "reading in GET /v1/runs/:source/:run; POST /v1/runs/:source/:run/steer", codeOnly("New. No real run has shown a reading yet.")),
  hub("Spend, cost per verified change and cost per repository", "live", "GET /v1/stats, /v1/stats/outcomes, /v1/cost/repos", CONTROL_UI),
  hub("What the Loki verify check said on the open pull requests of your repositories", "live", "GET /v1/verify-pr/checks (loopback bind; the gh login of the serving machine)", realRun("11.250.0 candidate: read three real results of one repository from GitHub")),
  hub("The file that turns the Loki verify check on, from a repository's page", "live", "GET /v1/verify-pr/setup (loopback bind; the gh login of the serving machine)", codeOnly("new in 11.250.0; nobody has set a repository up from it yet")),
  hub("Goals: a long goal run as parts, each with its own proof, each line with its orders and statement, what is left, and who is needed now", "live", "GET /v1/programs, /v1/programs/:id (loopback bind; the folders of this machine)", codeOnly("New in 12.0.0. Tested with made-up goals only. No long goal has been run on a real project and followed here yet.")),
  hub("Start a long goal, answer its question, tell it something or stop it, from the Hub", "live", "POST /v1/start with program, POST /v1/programs/:id/steer, /answer, /stop (loopback bind)", codeOnly("New in 12.0.0. Tested with made-up goals only. No long goal has been started, answered or stopped from the Hub on a real project yet.")),
  hub("Why runs fail", "live", "causes of GET /v1/montrics", CONTROL_UI),
  hub("A finished run's four lines, worded by the engine, with whose turn it is and the buttons this viewer may press", "live", "GET /v1/runs/:source/:run/result; lines and odd on GET /v1/work", codeOnly("New in 13.6.0. Tested with made-up runs only; no real run has been read through it yet")),
  hub("Needs you counts paused runs and deploys held for a yes, each with its buttons, and lists what is odd", "live", "GET /v1/needs, counts.needs and counts.odd of GET /v1/work", codeOnly("New in 13.6.0. Tested with made-up paused runs and held deploys only")),
  hub("The Work page answers four questions at the top (done, left, who, next) with one main button, and folds everything else under Details", "live", "The page of a piece of work or a run", codeOnly("New in 13.6.0. Looked at with made-up runs only")),
  hub("Let a paused run go on, or stop it, from Needs you and from its page", "live", "POST /v1/runs/:source/:run/resume, /stop (loopback bind)", codeOnly("New in 13.6.0. Looked at with a made-up paused run; no real run has been paused and let go on from the page yet")),
  hub("What undoing a run's change would do, and doing it where the machine allows it", "live", "POST /v1/runs/:source/:run/undo (loopback bind; loki undo --plan; applying needs LOKI_UNDO=1)", codeOnly("New in 13.6.0. No real change has been undone from the page yet")),
  hub("Accept or roll back a held deploy from the Hub, with a reason and the person's name in the signed record", "live", "POST /v1/ship/accept, /v1/ship/rollback (loopback bind; loki deploy accept, rollback)", codeOnly("New in 13.6.0. No real deploy has been decided from the page yet")),
  hub("Start a new app from one sentence in its own folder, with a private repository when asked, or add a repository from GitHub, from the Hub", "live", "POST /v1/start with new_app and make_repo, POST /v1/repos/remote, /v1/repos/add (loopback bind; the gh login of the serving machine)", codeOnly("New in 13.6.0. No real app has been started this way yet, and no real repository has been made for one")),
  hub("The first place of an app, on this computer, set up from the Hub after a yes to its lines", "live", "#deploys; GET, POST /v1/ship/place (loopback bind; writes .loki/policies.json)", codeOnly("New. No real app has been started in such a place yet.")),
  hub("Checking this machine", "live", "GET /v1/doctor (loki doctor --json)", NO_EVIDENCE),
  hub("A CLI reporting to a remote Hub", "live", "LOKI_CONTROL_URL, LOKI_CONTROL_TOKEN; loki control backfill", CONTROL_UI),
  hub("Connections: every replaceable part with what checked it, tested, removed and put back from the page, and a test notice", "live", "#settings/connections; GET /v1/connections, POST /v1/notices/test", codeOnly("New in 13.11.0. Tested with stand-ins only; no real outside system has answered yet")),
  hub("The signed record of a piece of work: its runs, decisions, deploys and approvals", "live", "GET /v1/changes/:id", CONTROL_UI),
  hub("One Hub per machine on 127.0.0.1:47821; an older one is replaced", "live", "loki control serve", suite("Loki's own command tests, on the code after 13.12.1")),
  hub("The deploys, checks and rollbacks of each environment", "live", "#deploys; GET /v1/ship/history (loopback bind; the records of this machine)", codeOnly("New. Tested with rehearsed deploys and made-up outcomes only; no real deploy has been read here yet.")),
  hub("Admin pages: people and roles, the endpoints code may go to, how long records are kept, organisations, and the audit records by person, run and action with the export", "live", "#org (tenancy on; admins and the Hub's owner); GET /v1/audit/records", codeOnly("New. Tested with made-up organisations only; the endpoint list is what a run says of itself, and a run that cannot reach the Hub is not held to it.")),
  hub("Every text field takes what a person writes: quotes, colons, lists, paths and several lines, sent whole; a pasted address or a $ amount is read as meant", "live", "New work, answers, steering, goals, checks and the admin pages", codeOnly("Tested in a browser with made-up text only.")),
  hub("What Loki knows about your repositories: each fact with its source, date, commit and state, and the last measured stale and leak counts", "live", "#knowledge; GET /v1/knowledge/facts (loopback bind; the owner's sources)", codeOnly("New. Tested with made-up facts only; nobody has read their own repositories' facts here yet.")),
  hub("An old system moved slice by slice: tests recorded, whether the new code is proven equal, and what each place runs", "live", "#moves; GET /v1/transforms (loopback bind; the folders of this machine)", codeOnly("New. Tested with made-up moves only; no real system has been moved and followed here yet.")),
  hub("A page anyone can read for one app: each acceptance line, its recording, its result here and on the live link, and the label", "live", "the Proof tab of a run with an app proof; GET /proof/<id>", codeOnly("New. Shown with a stub app proof only; no page of a real app has been made, and nobody outside has read one yet.")),
  hub("The rounds of a run: who built it, each move to a stronger model with its reason, what was sent back, and dollars per round", "live", "the Rounds tab of a run; GET /v1/runs/:source/:run/events", codeOnly("New. Read from stored runs with one model and from made-up events of an escalation; no real run has escalated and been read here yet.")),
  hub("Every question, approval and hold that waits on you on one page, with the answer on it; chat and ticket messages link to it", "live", "#needs/answer; GET /v1/needs", codeOnly("New. Shown with made-up runs and stand-in chat and ticket messages; nobody has cleared a real queue on it yet.")),
  hub("Work queue that workers lease from, and campaigns", "prev", "LOKI_QUEUE=control on the Hub", CONTROL_UI),
  hub("Organisations on by default: every run, change and audit row belongs to one, and a person of one never sees another's", "live", "loki enterprise org, member, token; LOKI_TENANCY=0 turns it off", codeOnly("Tested with made-up organisations and a copy of a 12.0.0 store. No team has shared one Hub yet.")),
  hub("Did merged changes last", "prev", "the number on Montrics: kept, reviewed or checked, and still standing", NO_EVIDENCE),
  hub("Tracker and pull request updates survive an outage", "prev", "LOKI_OUTBOX=1 on the runner", NO_EVIDENCE),
  hub("A container image of the Hub", "prev", "deploy/hub/Dockerfile and deploy/hub/compose.yaml; built from this repository, not published", NO_EVIDENCE),
  hub("Helm chart for the Hub, and worker pods that take work from its queue", "prev", "deploy/helm/control-plane; not exercised on a real cluster", NO_EVIDENCE),
  hub("Editing a contract's acceptance lines in the Hub", "none", "not built; the engine reads them from the issue or task, so edit the issue and preview again", NOT_BUILT),
  hub("Send back carries a note to the new run on the same machine", "live", "POST /v1/runs/:source/:run/retry; carrying a note to a queued run on another machine is not built", codeOnly("Tested with a stand-in start only; no real run has been sent back with a note yet.")),
  hub("Repository rules edited from the Hub", "none", "not built", NOT_BUILT),
  hub("How long runs, logs, audit rows and facts are kept, set by an organisation's admin (kept until then)", "live", "loki enterprise retention <org>; GET and PUT /v1/org/retention", codeOnly("Tested on made-up records at the exact boundary. No team has set it on its own Hub yet.")),
  hub("Who or what started each run, from a terminal or a job, and the kind of login, exported with every action for a security team", "live", "loki audit export; GET /v1/audit/export", codeOnly("Tested on made-up runs. No security team has loaded an export yet.")),
  hub("The audit records sent to a webhook or a syslog collector as they come, again after a failure", "live", "loki audit stream add NAME --to URL", codeOnly("Tested against a webhook and a collector of the test's own. No real security system has been connected yet.")),
  hub("Spend caps per person and per project and month, set by an admin: a warning before, one line when reached, and none until set", "live", "loki enterprise cap <org>; GET and PUT /v1/org/caps", codeOnly("Tested with made-up costs. No team has held real runs to a cap yet.")),
  hub("The knowledge layer served to a team's agents over the network, each person inside their own organisation and only what is shared with them", "live", "GET /v1/knowledge, /v1/knowledge/find; POST /v1/knowledge/mcp; loki knowledge share", codeOnly("Tested with two made-up organisations and sign-ins. No team has used it over a network yet.")),
  hub("An index kept fresh by push events, and by asking for the pushes nobody reported, for as many repositories as are connected; nothing a push made old is served as current", "live", "POST /v1/knowledge/push; loki knowledge add <address>, index", codeOnly("Tested with a stand-in code host and indexer. The thousand-repository measurement has not been run.")),
  hub("Stats, cost and fleet figures for the people of an organisation, of its own runs only, and of the repositories a member is held to", "live", "GET /v1/stats, /v1/stats/outcomes, /v1/stats/cost, /v1/stats/accuracy, /v1/cost/repos, /v1/cost/metering, /v1/fleet/runs, /v1/fleet/summary", codeOnly("New in 13.1.0. Tested with two made-up organisations. No team has read its own figures this way yet.")),
  hub("What every organisation of a company built, what it cost and what became of it, each figure with its rows", "live", "Organisation, Company; loki report scorecard --send", codeOnly("Tested with made-up scorecards of two organisations. No company has looked at it with real ones.")),
  hub("Two people answer and direct one run, each under their own name; different answers wait until one is chosen", "live", "A run's page; GET /v1/runs/<source>/<run>/answers, /steer", codeOnly("Tested with two made-up people and a stand-in runner. Two real people have not done it yet.")),
  hub("Several organisations under one company, and members held to a team or to single repositories", "live", "loki enterprise company, scope; GET /v1/company", codeOnly("Tested with two made-up organisations under one company. No company has set one up yet.")),
  hub("The model endpoints an organisation's code may be sent to, listed by an admin; a run to any other does not start", "live", "loki enterprise endpoint <org>; GET and PUT /v1/org/endpoints", codeOnly("Tested with made-up endpoints. No company has listed its own yet, and no run on a self-hosted model has been finished and priced.")),
  hub("Sign-in through an identity provider (OIDC or SAML), roles from its groups, and SCIM provisioning", "live", "loki enterprise sign-in set <org> oidc|saml; /auth/login; /scim/v2", codeOnly("Tested against two made-up providers that sign real tokens and assertions. No real identity provider has been connected yet.")),
  hub("A Postgres store for a team: several Hubs and runners write to one database at once", "live", "LOKI_CONTROL_DB=postgres://user@host/database; loki control copy moves a local file there", codeOnly("Tested on a Postgres 15 of the test's own: two Hubs written to at once lost no event. No team runs on it yet.")),
  // ---- Moving an existing system ----
  feat("An inventory of an old system at one commit: units, entry points, data stores, dependencies, and what was not read", "loki modernize <repo> --to \"<target>\" --dry-run", codeOnly("made-up systems and two public Python packages (docutils 0.22.4, python-dateutil 2.8.2); not tried on a customer's system")),
  feat("What the old code does is recorded as tests, hashed and passing on the old system, before any new code exists", "loki modernize, loki modernize capture", codeOnly("Python functions, and Python, Perl, Ruby, shell and Node programs, on made-up systems; no session has chosen the inputs on a real model yet")),
  feat("A slice reads proven equal only when every recorded test passes on the new code with the old code deleted", "loki modernize, loki modernize prove", codeOnly("stand-in builders and one stub engine run; no real model has written a slice yet")),
  feat("A proven slice is switched to its new code on one deploy target with a yes for that target, and switched back the same way", "loki modernize cutover, loki modernize rollback", codeOnly("a stub deploy program; no real target has been switched yet")),
  hub("An always-on runner takes work from the Hub, goes on with the same run after a forced restart, and sends every event", "live", "loki runner start; GET /v1/runners", RUNNER_STUB),
  hub("Stop a run on a runner from the Hub, chat, the tracker or loki stop, within 45 seconds and with who stopped it in its record", "live", "POST /v1/runs/:source/:run/stop; loki stop <run id>", RUNNER_STUB),
  // ---- Documented features (release notes 11.213.0 to 11.216.1, and 11.250.0) ----
  feat("The proof of a run as files beside its record: a readable page, the signed statement, the sealed pictures and the app proof's recordings; the two workflows upload theirs as an artifact the pull request body or the check links, elsewhere nothing is attached and the receipt comment says so", "loki receipt files <run id>; the receipt comment of loki start; loki-verify-pr.yml and loki-issue-to-pr.yml", codeOnly("new in 13.1.0; written and read only by made-up runs and stub workflows. No real pull request has shown the artifact link, and no picture has been opened from one")),
  feat("The receipt of a run as a small card to share: a picture, an SVG, a PDF and text, with the label the receipt gives and three parts a person can leave out", "the Record tab of a run on the Hub; GET /v1/runs/:source/:run/card; loki receipt card <run id>; the receipt comment and proof folder of loki start", codeOnly("new; the layout has not been looked at on a real run, and no picture has been pasted or shared from a real browser")),
  feat("Hand a run from this machine to a runner; it goes on there under the same id and record", "loki runner give", RUNNER_STUB),
  feat("Hand a GitHub issue to a runner with its claim, its work and its pull request", "loki runner give <owner/repo>#<n>", codeOnly("Unproven on GitHub. Shown by repo-record against a local git remote and a stand-in Hub: the claim, the branch and the record arrive; no real issue was handed over")),
  feat("The runner's Hub token and logins are in no environment a build session can read", "loki runner start", codeOnly("Unproven in the container and on Linux. Shown by control-ui with real processes and a stub model")),
  feat("The tests and the proof an independent session wrote are kept where no build session may open them", "~/.loki/blind", codeOnly("Unproven with a real model. Shown by scope-and-fix, decompose-and-intake and engine10-e2e-stub with a stub model")),
  feat("Start work, answer questions and approve what holds a run from Slack", "loki runner listen; LOKI_SLACK_CHANNELS", ENTRY_STUB),
  feat("Start work from a labelled Linear ticket and answer its questions as comments", "loki runner listen; LOKI_LINEAR_TEAMS", ENTRY_STUB),
  feat("Work a killed run had already written is checked and delivered as its change; what a person edited meanwhile is not", "loki start after a crash", codeOnly("Unproven on a real run. Shown by run-safety with a stub model: the run and its worker are killed with SIGKILL and started again")),
  feat("Each acceptance line of an app proved by a script a separate session wrote, run with a recording, and shown only when the script fails with the line's routes stubbed out", "loki app-proof run", codeOnly("#910, #911: stub checker session and a stub app only; no real model or browser run. The turn by turn look at a page and the run on the version before the change are new and shown by no real run")),
  feat("The fixed safety list before a preview is published: a secret in the client bundle, a route open with no sign-in, row level security off, a development database at production", "loki app-proof safety", codeOnly("#912, #913: planted cases in a stub app only. loki deploy runs it before a preview is published and stops on any finding nobody accepted; no real preview has been made yet.")),
  feat("A named person accepts one safety finding of one app with a reason; it is on the statement and the proof page, and lapses when that route or file changes", "loki app-proof accept", codeOnly("#912: new in 13.1. Stub apps only; no real app has been previewed with an accepted finding yet.")),
  feat("The same line scripts run again on the live preview link; a line that fails there holds the label", "loki app-proof rerun --live-url", codeOnly("#914: a local stand-in for the link only. loki deploy runs them again once a preview is live; no real preview has been made yet.")),
  feat("Every statement names the adapter and its version, the model and the host it went to, the isolation tier as run, the label definition version and the checker's model roles; its schema is published", "receipt.json, schemas/statement.schema.json", codeOnly("#337, #916: shown by stub runs and a pinned older receipt only")),
  feat("After a check that did not pass, a model picks the next step and says why; the old rule decides when it gives no usable answer", "loki start; loki status", codeOnly("New in 13.0. Seen on stubbed runs only")),
  feat("Work that stalls moves to the next model you allowed, and the receipt names each move with its cost", "loki start; model_policy in loki.yaml", codeOnly("New in 13.0. Seen on stubbed runs only; how much more it solves is not measured")),
  feat("The models allowed per role and adapter, from loki.yaml, printed at the start and on the receipt", "model_policy in loki.yaml; loki start --dry-run", codeOnly("New in 13.0. Seen on stubbed runs only")),
  feat("The proof, the tests written without seeing the change and the reading of the lines run on one fixed model, named on the receipt", "loki start; checker_models in providers/model_catalog.json", codeOnly("New in 13.0. Seen on stubbed runs only; that model has no held-out count on record")),
  feat("The Loki verify check says the first error the test runner printed, and carries its result for programs", "loki verify-pr", realRun("11.250.0 candidate: 22 public pull requests whose tests failed in the container, each with its first error")),
  feat("A pull request check signed by the workflow on the default branch, checked by anyone who knows the repository, its default branch and the commit", "loki verify-pr init --attest; loki verify FILE --repo, --branch, --commit", codeOnly("New. Forged and honest statements were tested with a stand-in GitHub and a stand-in Sigstore; no pull request on GitHub has been signed yet.")),
  feat("The kind and size of a request read by a model, S to XL; the word rule only when it gives no answer", "loki start; loki stats --outcomes shows how often the size was right", codeOnly("the size words were right on 13 of 15 stored runs of one repository (the word rule on 3); the job kind and the four sizes have been tested with stubs only")),
  feat("A long goal's lines frozen and hashed before planning, with a product plan and a technical plan the person sees once and can change", "loki start --program", codeOnly("tested with stub sessions only; no goal has been planned with a real model")),
  feat("A goal cut into work orders whose graph is checked: every line in an order, no cycle, each interface between repositories named", "loki start --program, --repo, loki.yaml workspaces", codeOnly("tested with stub sessions only")),
  feat("A context pack for each work order, chosen by a model and hashed in the order's record", "loki start --program", codeOnly("tested with stub sessions only; nobody has measured whether it helps")),
  feat("The goal ledger: every line shown, open or dropped with your agreement, with asks, days and dollars", "loki status, loki answer --text \"accept drop L3\"", codeOnly("tested with stub sessions only; no goal has finished with a real model")),
  feat("Orders land on a goal branch in graph order, each command rerun in its own folder on the final tree, and a model says whose fault a failed integration is", "loki start --program", codeOnly("tested with stub sessions only")),
  feat("A run works in a worktree of its own with nothing asked, and the checkout is left as it was", "loki start (--isolation checkout works in the checkout)", NO_EVIDENCE),
  feat("Claude Code's sessions, and Loki's own checks, run in containers when you ask for it; any other agent's always do", "loki start --isolation container", NO_EVIDENCE),
  feat("A push or pull request that fails says which kind of failure it is: policy, auth, no-diff, rate-limit, network or other", "loki start, loki receipt show", NO_EVIDENCE),
  feat("A command that runs, prints or starts processes without end is stopped on every agent that uses the shell Loki names, and session.ended says by which limit", "loki start; LOKI_CMD_MAX_S, LOKI_CMD_MAX_OUTPUT_BYTES, LOKI_CMD_MAX_PROCS", NO_EVIDENCE),
  feat("The agent a run starts is held to the version and checksum its adapter was tested with, and the statement names it", "loki start (--allow-unpinned-agent); adapter_version and adapter_pin in the receipt's ran_under", NO_EVIDENCE),
  feat("A person can cap the child sessions of a session", "LOKI_MAX_CHILD_SESSIONS", NO_EVIDENCE),
  feat("The model's login is held by a proxy outside the session where it is a header, and the statement says where it was", "loki start; model_login in the receipt's ran_under", NO_EVIDENCE),
  feat("Codex builds a run in a container, through the Agent Client Protocol, with the same checks and record", "loki start --provider codex", codeOnly("the protocol client passes the conformance cases on a stub agent; Codex itself has not been run")),
  feat("Gemini CLI builds a run in a container, through the Agent Client Protocol, with the same checks and record", "loki start --provider gemini", codeOnly("the protocol client passes the conformance cases on a stub agent; Gemini CLI itself has not been run")),
  feat("Loki's own loop builds a run on any model behind an OpenAI-style or Anthropic-style API, your own server included, in a container and with no agent program installed", "loki start --provider loki --model <id>", codeOnly("shown on a stand-in model only; its conformance cases have not been run, and no run on a real model has been finished")),
  feat("A repo check that fails when the agent says it is done goes back into the same session, on every agent that can go on with a session", "loki start --provider opencode, codex, gemini or loki; LOKI_E10_STOP_CHECKS=0 turns it off", codeOnly("unproven on these agents: stub legs only, not run yet; no real session of theirs has been sent a failed check")),
  feat("Loki's own loop makes an edit that differs from the file only in spaces, quotes or Unicode forms, and tells the model of a third identical failure and of a call cut at its length limit", "loki start --provider loki", codeOnly("unproven: stand-in model legs only, not run yet; no real model has been given these answers")),
  feat("Reading a pull request's comments and sorting issues before a run are held to the model endpoints an organisation allows, as a run is", "loki verify-pr respond (loki address); loki issues run --triage", codeOnly("Tested with a made-up organisation. No company has used it yet.")),
  feat("What the Loki verify check would have said about the last merged pull requests of a repository: its wrong-hold rate and its NOT PROVEN rate", "loki verify-pr --history N", codeOnly("Tested on three made-up pull requests. No repository's history has been replayed yet.")),
  feat("How many wrong versions of a repository's own merged changes its tests and the Loki verify check let through", "loki verify-pr --history planted N", codeOnly("Made-up repositories only. No real repository has been run yet.")),
  feat("On a new machine each step says how long it has been since the install, and the first run that gives a label says the total", "loki doctor, loki tour --live, loki start", codeOnly("Tested with a made-up clock. No person has been timed on a fresh machine yet.")),
  feat("A change to code that refuses or rewrites hostile input is proved by running hostile inputs through it, each also in split and mixed-case shapes; a reviewer can add inputs", "loki start", codeOnly("Tested on a made-up filter with the fault four reviews missed. No real run has used it, and how often it finds something is not measured.")),
  feat("One record per repository, found from its remote and shared by every clone", "~/.loki/repos/<host>/<owner>/<name>", realRun("three runs from different folders appended to one record")),
  feat("A start outside a checkout runs in a worktree based on the remote default branch, never on local commits", "loki start owner/repo#N", realRun("each real run named the origin commit it started from")),
  feat("An issue on your own GitHub server: read, cloned, pushed to and given its pull request there", "loki start --host HOST owner/repo#N", codeOnly("#996: a stand-in gh and local git only; not run on a real server yet")),
  feat("The worktree is removed at the end once the pull request holds the work", "loki start owner/repo#N", realRun("removed at the end of three real runs")),
  feat("Otherwise the worktree is kept with a printed reason", "loki start owner/repo#N", NO_EVIDENCE),
  feat("A second start of an issue a live run holds names the holder; a dead holder's lease is taken over", "~/.loki/repos/.../issues", START_TESTS),
  feat("With no git identity and no GitHub sign-in a run stops before any spend", "loki start", START_TESTS),
  feat("A cost quote sized from the issue text, with no model call, printed before spending", "loki start, loki issues run", realRun("printed on three real runs")),
  feat("The quoted cost range holds the actual cost", "loki start, loki issues run", codeOnly("the range missed the actual cost on all three real runs")),
  feat("The issue is claimed as the remote branch loki/issue-N", "loki start owner/repo#N", realRun("11.216.0: branch created, first commit claims the issue")),
  feat("A second person or machine starting a claimed issue is stopped and shown the holder", "loki start owner/repo#N", NO_EVIDENCE),
  feat("List claims and take a stopped holder's issue over", "loki claim list, loki claim --takeover N", NO_EVIDENCE),
  feat("A failed or interrupted run frees its claim; a bare claim is taken over after a day", "LOKI_CLAIM_STALE_MIN", NO_EVIDENCE),
  feat("The draft pull request opens as soon as the issue is claimed", "loki start owner/repo#N", realRun("11.216.0: the draft opened at the claim")),
  feat("A run with nothing to deliver closes its early draft", "loki start owner/repo#N", NO_EVIDENCE),
  feat("A rerun of an issue with an open Loki draft continues its open items", "loki start owner/repo#N", codeOnly("a real rerun was refused while the draft listed open items; use --fresh")),
  feat("A reviewer finding of kind DEFECT, or with no kind, holds the label at NOT PROVEN until it is fixed or shown wrong by a check Loki ran itself; the builder's word alone does not close it. A finding still held becomes one question with choices; a fixable one gets one more builder turn", "loki start, loki answer --accept or --text", NO_EVIDENCE),
  feat("A run that would end FAILED or NOT PROVEN first has a model sort each open item (fix now, not this change, cannot in this run) and fixes the fix-now items in the same run; a round that closes nothing is undone (off with LOKI_JUDGE=off)", "loki start", codeOnly("three stub legs on an injected judge answer; no real run measured")),
  feat("The next step for each open item is written by a model and never says to rerun when that cannot help", "end of run, the Hub", codeOnly("a real run advised a rerun that was then refused")),
  feat("Task size judged by a model", "loki start", realRun("intake size judged by a model on two real runs")),
  feat("Example text in quotes inside an acceptance line is not read as something the change must add", "loki start", realRun("11.216.1: the lines a 11.216.0 run held were met")),
  feat("The receipt is posted as one comment on the pull request for every outcome; cost left out on public repositories", "loki start owner/repo#N", realRun("comments on three pull requests, none with a cost line")),
  feat("The receipt comment carries the signed envelope that verifies offline", "loki verify", codeOnly("on real runs the comment said the envelope was not issued; the local receipt is signed")),
  feat("Every text the shell and Python commands send to a model (heal, agent, grill, quickstart, edit, chat, plan, the wiki, magic) has its tokens masked first", "loki agent, loki grill, loki wiki", codeOnly("recorded with a stand-in for the model program; no real session has gone through it")),
  feat("The check of a change without a run is one TypeScript command: build, tests, syntax, made-up data, secrets, dependencies, the running app, the spec", "loki verify [base], loki verify --fast", codeOnly("compared with the old verifier on two small made-up repositories; no real project measured")),
  feat("Label definition version 2, measured beside the label and gating nothing: a session that never saw the change writes a test for each line; three runs before and after, and the change taken back, decide what is shown", "loki verify <run> --label-version 2 [--writers 2]; LOKI_E10_WALL=blind", codeOnly("legs on played writer sessions only; no real writer, cost or error rate measured, and gate C2 has not run")),
  feat("Practice on past work: Loki builds past changes of a repository from their issue text alone and counts how many pass the tests the merged change added, with the price before the start, a reason for each change and a stop; a change that could not be run or judged is counted apart", "loki practice N", codeOnly("Shown with stand-ins only. No repository has been practised on yet.")),
  feat("One recorded reading of how a request is meant (changelog, every place, formatting, lint, open choices), each point with the person's own words, read by every step and shown with one press to correct a line", "loki start; What was asked on a run's page in the Hub", codeOnly("Shown with stand-in answers only. No real run has recorded a reading yet.")),
  feat("A test the base commit already has is read as proof of a pull request, beside the verdict", "loki verify-pr --label-version 2", codeOnly("legs on a made-up sandbox; no real pull request measured")),
  feat("The steps the base commit's CI file lists before its tests run in the pull request check's sandbox, and base tests must hold with the test files in another order", "loki verify-pr; loki verify-pr --label-version 2", codeOnly("New. Written against a made-up sandbox; no container has run a setup step or a second order yet.")),
  feat("The receipt comment is edited in place on later pushes", "loki start owner/repo#N", NO_EVIDENCE),
  feat("Trusted receipt keys decide verified, unchecked or unverified", "loki.yaml receipts.trusted_keys", codeOnly("legs exist in receipt-roundtrip; no log names them on a release tree")),
  feat("The proof of a run or a pull request check as one comment on the pull request that follows its head commit", "LOKI_PROOF_ON_PR=1; loki start, loki verify-pr reseal --post", codeOnly("unproven: stub legs only, not run yet; no comment was written on a real pull request")),
  feat("Fix the red check starts a run that is told which check and what it printed", "Needs you in the Hub", codeOnly("unproven: stub legs only, not run yet; no real check's log was read")),
  feat("The test suites, one at the root or one per package, get the stored test values, on the change, its base and the merge, and their values are masked", "loki deploy secrets for the step tests; loki start", codeOnly("unproven: stub legs only, not run yet; no real repository's suite was given a value")),
  feat("The services and databases the base commit's CI or compose file names are started beside the pull request check's box, on a network with no way out", "loki verify-pr", codeOnly("unproven: stub legs only, not run yet; no real container was started")),
  feat("Tests that changed result on the same code are remembered per repository and named beside the measurement, and Jest files get a second order", "loki verify-pr --label-version 2; .loki/verify-pr/flaky", codeOnly("unproven: stub legs only, not run yet; no real Jest has run with the second order")),
  feat("A session of a goal in a container reaches the npm registry by name: a package the lock does not hold needs the goal's leave", "loki start with a goal and a container session, in a repository with an npm lock; loki control grants give", codeOnly("unproven: stub legs only, not run yet; no real container or registry was used")),
  feat("A workspace run is one goal, and the workspace's own command runs once on the final trees and can only lower the label", "loki start --workspace; loki workspace run", codeOnly("unproven: stub legs only, not run yet; no real workspace was run this way")),
  feat("A session's agent token also works when its run holds a run token or a queue token, read only and for as long as the queue item is leased", "LOKI_AGENT_TOKEN in a session a queue worker started", codeOnly("unproven: stub legs only, not run yet; no real queue worker has used one")),
  feat("Turn the receipt comment off", "loki.yaml receipts.pr_comment: false", NO_EVIDENCE),
  feat("List this repository's Loki pull requests and receipts from any machine", "loki runs --remote", NO_EVIDENCE),
  feat("One onboarding pull request with loki.yaml and a CODEOWNERS line", "loki onboard pr", NO_EVIDENCE),
  feat("Instruction files read from the default branch at the base commit; hidden Unicode stripped", "AGENTS.md, CLAUDE.md", NO_EVIDENCE),
  feat("Knowledge written into the run's pull request with a pointer in AGENTS.md and CLAUDE.md", ".loki-knowledge/", NO_EVIDENCE, "prev"),
  feat("The first knowledge page lists the setup and test commands that worked", ".loki-knowledge/KNOWLEDGE.md", codeOnly("the first real page had no test command and a whole script as the setup line; the code now writes both, not yet seen on a real page")),
  feat("Every session finds what Loki keeps about the repository as small files in its checkout, each marked checked, note or review; one whose file changed is marked old, one whose file is gone is left out", ".loki-knowledge/checked, notes, reviews and INDEX.md", codeOnly("typecheck only; guard rows not run; no real run has read one")),
  feat("A session leaves a note for later runs; it is masked, marked as a note and never called checked, and one from a run that read text from outside the team waits for a person", ".loki-knowledge/notes/", codeOnly("typecheck only; guard rows not run; no real run has left one")),
  feat("Read, correct and delete what Loki keeps about a repository", "What Loki knows on a repository in the Hub; /v1/knowledge/folder", codeOnly("typecheck only; not seen in a browser")),
  feat("Show knowledge, turn it on or off", "loki knowledge show, on, off; LOKI_KNOWLEDGE=off", NO_EVIDENCE),
  feat("Where the time and dollars of delivered work go, part by part, with building opened into its parts", "loki stats stages; Montrics in the Hub; GET /v1/montrics/stages", codeOnly("not run")),
  feat("The second reader as its own part of building, and the looks before a yes counted on their own line", "loki stats stages; Montrics in the Hub; GET /v1/montrics/stages looks", codeOnly("not run")),
  feat("One time target for an organisation, and a plain verdict on it after 30 days against what was measured when it was set", "Montrics in the Hub; /v1/montrics/target", codeOnly("not run")),
  feat("One press says merge this one for the commit that was checked, and takes it back before it merges", "Needs you in the Hub; loki deliver arm, disarm; POST /v1/ship/delivery/merge, /v1/ship/delivery/unmerge", codeOnly("not run; no real code host")),
  feat("One press merges every listed change that is ready, each for the commit that was checked; one that is refused stays with its reason", "Needs you in the Hub; POST /v1/ship/delivery/merge-many", codeOnly("not run; no real code host")),
  feat("The order to read a change in, on its page in the Hub, the same as in the pull request, with every file listed", "Change on the work page; GET /v1/work/:id/diff", codeOnly("not run")),
  feat("A person marks a file, or a whole fold of moved or generated files, as read, and the mark falls away only when the file's content changes", "Change on the work page; PUT /v1/work/:id/read", codeOnly("unproven: stub legs only, not run yet; not seen in a browser")),
  feat("Remarks on lines of a change, kept in the Hub and sent to Loki as one start, and an approval or a request for changes given from the Hub", "Change on the work page; /v1/work/:id/remarks, /v1/work/:id/verdict", codeOnly("unproven: stub legs only, not run yet; no real run was started and no real review was written")),
  feat("Line remarks of the code host's review read with path, lines, writer and replies, and a review written under the sign-in in use", "integrations lineRemarks, writeReview, whoAmI", codeOnly("unproven: GitHub only, stub legs only, not run yet; no real code host was called")),
  feat("The pull request draws the shape of a change as a call tree and a file tree and lists every changed file the shape does not name", "the How this change fits together section of the pull request; LOKI_E10_EXPLAIN=0 turns it off", codeOnly("typecheck only; not seen on a real run")),
  feat("A later review of a pull request reads only what moved since the commit a model passed, and names the open findings nobody touched", "the review.moved event; Since the last review in the pull request and on the work page", codeOnly("typecheck only; not seen on a real run")),
  feat("A remark on one part of the explanation goes on with the same pull request", "Remark on this part on the work page; POST /v1/runs/:source/:run/retry note", codeOnly("typecheck only; not seen on a real run")),
  feat("How many delivered changes went back to the builder, the middle and the most", "Montrics in the Hub; GET /v1/montrics/stages rounds", codeOnly("not run")),
  feat("What closed, what is still open and what is new since the last review, on the work page", "the review.since event; Since the last review on the work page", codeOnly("not run")),
  feat("Open reviewer findings placed at their lines on the pull request or merge request", "integrations placeFindings; engine10/stages/pr.ts", codeOnly("GitHub and GitLab, stand-ins only; no real code host was called")),
  feat("The thread of a finding a later run closed gets a reply and is resolved, and the pull request says what moved since the last review", "integrations placeFindings closed; engine10/pr_body.ts closedFindingRows, sinceSection", codeOnly("GitHub and GitLab, stand-ins only; no real code host was called")),
  feat("A thread that got its reply but was not resolved is resolved by the next run, and the work page says how many could not be closed and why", "integrations placeFindings; Since the last review on the work page", codeOnly("not run; no real code host")),
  feat("Delivery goes on after a merge on GitLab and Forgejo: preview and staging, your yes before production, watch and take back", "Delivery in the Hub; integrations mergeState merge_commit; ship/deliver.ts", codeOnly("stand-ins only; no real code host was called")),
  feat("The Hub reads the state of a pull request on another code host (open, draft, merged, closed) from a checkout on its machine and that host's key", "the pull request on the work page; control-plane repos.ts prReader", codeOnly("stand-ins only; no real code host was called")),
  feat("One change across many repositories follows its pull requests on other code hosts and tells their owners once", "wide/local_deps.ts prOf, tellOwners", codeOnly("stand-ins only; no real code host was called")),
  feat("Open the pull request from the Hub on another code host: the change the run opened is confirmed by its record and shown with its link", "control-plane routes/decisions.ts publish; runs.ts deliveryOf", codeOnly("stand-ins only; no real code host was called")),
  feat("A gone pod, container or CI runner is forgotten by the Hub by itself; a gone machine and a runner whose key was trusted or revoked stay", "control-plane routes/runners.ts forgetGone", codeOnly("not run; no cluster")),
  feat("A standing take goes on when the repository's checks fail on Loki's pull request, or when the next step is Loki's own", "the second box of the standing take in the Hub; PUT /v1/backlog/take itself", codeOnly("not run; no real code host")),
  feat("Needs you says which cards Loki goes on with by itself, below the ones that wait for a person", "Needs you in the Hub; GET /v1/needs by_itself", codeOnly("not run")),
  feat("A row whose promises are all met and which is still not proven or failed says what is missing", "Work, a repository and Needs you in the Hub; GET /v1/work proof.missing", codeOnly("not run")),
  feat("Every read of the second reader is counted, the final one and the ones thrown away too", "Montrics in the Hub; loki stats stages; the review.cost and review.discarded events", codeOnly("not run")),
  feat("A runner for every repository takes looks", "loki queue work --any-repo", codeOnly("not run; no runner on a second machine has read one")),
  feat("Several tries for each issue when many issues start at once", "Tries beside How many at once in the Hub; POST /v1/repos/start-issues tries", codeOnly("not run")),
  feat("Send back through the work queue carries the note to the run that takes it", "Send back in the Hub; POST /v1/runs/:source/:run/retry", codeOnly("not run")),
  feat("More than one try from the Hub, also through the work queue, with the cost said before the press; a retry says how many tries it makes", "Tries under More options; POST /v1/start tries; POST /v1/runs/:source/:run/retry tries", codeOnly("not run; no runner on a second machine has taken one")),
  feat("The agents Loki can drive on this machine, how each is chosen and what it cannot do", "loki doctor; loki doctor --json agents", codeOnly("not run")),
  feat("The start box says what each agent cannot do, as loki doctor does", "Provider under More options; GET /v1/providers cannot", codeOnly("not run")),
  feat("The skill asks the installed program for the guide of its own version", "loki help skill", codeOnly("not run by an agent")),
  feat("Where each setting comes from, and which a pull request cannot set", "Settings in the Hub; GET /v1/config sources", codeOnly("not run")),
  feat("A chat thread hears how the work it started ended, also through the queue, and once that it was merged", "loki control chat", codeOnly("not run; no real chat workspace")),
  feat("A notice on your own screen when a run in a terminal ends or asks", "on by default in a terminal; LOKI_NOTIFY_DESKTOP=0 or loki doctor --parts notices/desktop --off turns it off", codeOnly("not run on a real screen")),
  feat("A sandbox turns the notice on your own screen off", "LOKI_NOTIFY_DESKTOP=0 in the worktree sandbox, the Docker launches and docker/docker-compose.yml", codeOnly("not run")),
  feat("A receipt PDF says when a text on the card is not in Latin letters", "automatic; the picture of the card holds the full text", codeOnly("not run; no PDF has been looked at")),
  feat("A kind of change that has earned merging alone is offered to an administrator", "Needs you in the Hub", codeOnly("not run")),
  feat("The notice of a finished change says its proof and longest part and links to it on the Hub; a run ends naming its longest part", "loki start; chat notices", codeOnly("not run")),
  feat("A matched person merges a ready change from a chat thread: the line merge owner/repo#N, then a plain yes", "loki control chat; merge owner/repo#N in a public thread", codeOnly("not run; no real chat workspace or code host")),
  feat("A turn that changed no file does not run a proof that passed whole again, and a run ends saying what it kept", "loki start", codeOnly("not run")),
  feat("Tokens by kind for each part of building, and how many later runs went on or started over", "loki stats stages for the tokens; Montrics in the Hub for both", codeOnly("not run")),
  feat("A ready run ends with the command that merges it, and that command refuses a pull request whose last Loki run is not VERIFIED at that commit", "loki start; loki deliver arm", codeOnly("not run; no real code host")),
  feat("A known hole shows the decision a person made on the same hole in another repository", "Holes in the Hub; GET /v1/holes", codeOnly("not run")),
  feat("A known hole opens from its row with its buttons, and Decide the same takes over a decision made in another repository", "Holes in the Hub; POST /v1/holes/:key/decide", codeOnly("not run")),
  feat("Review and judging calls are a part of building of their own", "Montrics in the Hub; GET /v1/montrics/stages; loki stats stages", codeOnly("not run")),
  feat("The pull request says in which order to read its files", "loki start owner/repo#N", codeOnly("not run")),
  feat("After a person says a change was read too low, the exact line that makes Loki always look at that folder", "Needs you in the Hub", codeOnly("not run")),
  feat("A merged change that was reverted or rolled back leaves one proposed note, read by no run until a person approves it", "the Knowledge tab of a repository", codeOnly("not run")),
  feat("A medium-risk run with a red check runs the full test command on the final candidate only", "LOKI_E10_FULL_SUITE_FINAL_ONLY_MEDIUM=0 turns it off", codeOnly("not run")),
  feat("Compare recorded runs with and without shared knowledge, the earlier-outcomes block or lessons in the brief; pair two runs of one issue", "loki runs --compare knowledge|outcomes|lessons; LOKI_COMPARE_ID", NO_EVIDENCE),
  feat("Symbols, references and text across several repositories, with the call edges their manifests and contracts declare", "loki knowledge add, sync, find, sources; the Hub's /v1/knowledge", codeOnly("#978: a suite with symbol indexes the real indexer wrote for two fixture repositories, and one real index of this repository; no run on a person's repositories")),
  feat("A change across repositories in a safe order (expand, migrate the callers, contract), with one signed statement over every pull request", "loki start --program --repo", codeOnly("#865, #985: a library and two callers on stub parts with local origins; no real-model run over several repositories measured")),
  feat("The knowledge layer served to any agent on this machine over MCP", "loki knowledge mcp; POST /v1/knowledge/mcp", codeOnly("#978: called in process by a suite; no real agent session has used it")),
  feat("Facts that go stale when their code changes and rules that are retired when their check fails", "loki knowledge fact, confirm, check", codeOnly("#980: planted cases in a suite; no fact of a real repository has been through a change")),
  feat("Answers limited to what the asker and the run can both read; an old reading of the rights refuses", "loki knowledge report, --as, --run-as", codeOnly("#984: planted cases in a suite; no real source with restricted readers has been read")),
  feat("Issues, pull requests and review comments with the repository's own readers", "loki knowledge add github:owner/repo", codeOnly("#981: a stub gh; no real repository has been read")),
  feat("Jira and Linear tickets and comments with their readers", "loki knowledge add jira:PROJECT, linear:TEAM", codeOnly("#982: a stub server; no real tracker has been read")),
  feat("Confluence pages with their readers, and documents that no longer match the code", "loki knowledge add confluence:SPACE; loki knowledge drift", codeOnly("#983: a stub server; no real space has been read")),
  feat("A live preview of any build that starts, with its own Postgres database, labelled when the build is not proven", "loki deploy --execute --destination preview; loki deploy down", codeOnly("Tested with stand-ins for the Vercel and Neon commands only. No preview has been made on a real account yet.")),
  feat("A deploy target is used only after a person said yes to it once", "loki policy approve deploy:<target>", codeOnly("Tested on made-up projects with a stand-in for the host's command.")),
  feat("Opt in to a separate pull request for knowledge", "loki.yaml knowledge.write: true", codeOnly("local Git branch and stub pull request in fixtures/knowledge/facts.ts")),
  feat("The MCP server in TypeScript: 46 tools over stdio (45 over loopback HTTP), 2 resources and 2 prompts for an editor or agent; `loki mcp install` registers it", "loki mcp, loki mcp install --client claude|cursor|vscode|windsurf", codeOnly("New in this release. Tested with a stand-in client on made-up projects; no real editor has called it yet.")),
  feat("The language-server proxy in TypeScript: symbol lookup, references, definitions and diagnostics from the language servers on PATH", "loki mcp lsp", codeOnly("New in this release. Tested against a stand-in language server; none of the real servers (typescript-language-server, pyright, gopls, rust-analyzer, jdtls) was run.")),
  feat("Accept a held review question, or answer it in words", "loki answer <run> --accept, --text", NO_EVIDENCE),
  feat("Preview, staging and production of each target, with what is in each, who said yes, and a refusal for each missing step", "loki deploy environments, to, yes, history", codeOnly("new; shown by a rehearsal on this machine only, no real target has been deployed to")),
  feat("Secrets typed into a form, encrypted, given only to the step that needs them, with that step's output masked", "loki deploy secrets", codeOnly("new; shown with made-up values only")),
  feat("A change that touches production data, sign-in, payments, personal data, infrastructure or permissions waits for a named approver", "loki deploy holds, approve; production.approvers in .loki/policies.json", codeOnly("new; one planted change per class is held in a test, no real change yet")),
  feat("A schema change and its reversal run on a copy of the data before the change touches an environment", "loki deploy to", codeOnly("new; shown on a rehearsal database only, never on a real Postgres")),
  feat("Rollback puts back the earlier build and its data", "loki deploy rollback", codeOnly("new; shown on a rehearsal only")),
  feat("Production through your own pipeline, started and watched with a short-lived credential", "production.targets with provider pipeline", codeOnly("new; shown against a stand-in for the GitHub CLI only")),
  feat("After a deploy: health, the app proof's own lines and read-only scripts against the live address, an error watch, and accept, hold or roll back", "loki deploy to; loki deploy --execute", codeOnly("new; shown against an app on this machine only; no line script has run against a real deployed app yet")),
  feat("A deploy that is held can be accepted by a named person with a reason, when the app answers", "loki deploy accept", codeOnly("#1014: new in 13.1. Shown on a rehearsal only")),
  feat("A database for staging and production from one provider, its address kept in the secrets store", "loki deploy database create", codeOnly("new; the provider's calls are checked against a stand-in, no real database has been created")),
  feat("Which kinds of VERIFIED change may merge without a reviewer: a person allows a kind only when 9 of its newest 10 settled changes were reviewed or checked and stood with none taken back, and a revert, rollback or incident takes it back; enforced by your branch rule", "loki merge policy", codeOnly("new; no repository uses it yet")),
  feat("What became of the changes Loki labelled, by kind, beside the changes people made in the same repository", "loki report scorecard", codeOnly("new; no outside repository has been scored and no rows have been checked by hand")),
  feat("The hosts each container session reached and was refused, kept outside the session in a log that shows when it was changed", "loki runs --network", codeOnly("new; the request line and the log are shown on made-up requests, no container session has been logged yet")),
  feat("The commands a session's stream reported, masked, on the run's record, with one trace for a whole goal", "loki runs --network <run> --commands; Safety on the run's page in the Hub", codeOnly("unproven: stub legs only, not run yet; a command the stream reported no time for, or one repeated word for word, may be missing from the count")),
  feat("A watch that counts what a session was refused and pauses the run on your limit or when a model says the pattern looks steered", "LOKI_WATCH, LOKI_WATCH_PAUSE_AT; Go on and Stop in the Hub", codeOnly("new; shown with a stand-in for the model's answer only")),
  feat("A watch rule of yours that stops the run on the Hub, with edits counted against the plan's own files, and one press that stops a goal or an organisation", "LOKI_WATCH_STOP_AT; Stop on every runner on the goal's page; Runners in the Hub", codeOnly("unproven: stub legs only, not run yet; no real run was stopped by a rule")),
  feat("Leave a person gives a goal: named actions in named repositories, until a date and a count, taken back at any time; production, data, sign-in, payments and permissions are never covered", "loki control grants list|give|take-back", codeOnly("new; opening a pull request and a preview deploy of a goal ask for a grant today, shown against a stand-in Hub; the question on the goal's page and how far its answer reaches are unproven: stub legs only, not run yet")),
  feat("Each session's own name, role and the person it acts for, with a credential that only reads", "session.started and session.ended in a run's log; the run page in the Hub", codeOnly("new; the credential is checked in a test, no session has used one against a real Hub")),
  feat("The agent that built a change is named on its commit and pull request, its credential ends with its session or a stop of its run, and a run that used something later withdrawn says so", "the commit and the pull request; loki status", codeOnly("unproven: stub legs only, not run yet; no real pull request has carried the name")),
  feat("A run marked not trusted: what it taught is withdrawn and the runs that used it are named; what a run learned beside an outsider's issue waits for a check or a person", "loki undo --distrust <run>", codeOnly("new; repository facts only, one planted false fact")),
  feat("A run sent as a trace to your own collector: names, times, cost and labels only", "LOKI_TRACE_ENDPOINT, LOKI_TRACE_HEADERS, LOKI_TRACE_LINK", codeOnly("new; sent to a stand-in listener on this machine only")),
  feat("One Montrics page: six numbers, the rows behind each, and the same figures in loki metrics, the API and the CSV, all counted from one definition table", "Montrics in the Hub; loki metrics", codeOnly("new; the figures are checked on made-up pieces of work, no real organisation has read the page")),
  feat("Every run keeps a trace id and a trace of its own, with or without a collector; a collector or a folder only receives a copy", "trace_id in run.started; LOKI_TRACE_FILE", codeOnly("new; the trace is built from the run's own events and sent to a stand-in only")),
  feat("A check that the numbers agree: each figure against its rows, the page against the CSV, a run's stored row against its events, and this machine against the Hub", "loki doctor --numbers; Numbers agree in the Hub", codeOnly("new; shown on a store with planted differences, not on a real organisation's")),
  feat("What happened to earlier Loki pull requests (merged as delivered or edited, closed, reverted, checks) is recorded and read into the next issue run's brief", "loki runs --outcomes; LOKI_OUTCOMES=off", NO_EVIDENCE),
  feat("The Hub reads what became of the pull requests of every repository on its machine every 6 hours, with no run and no command", "loki control serve; LOKI_OUTCOMES=off", codeOnly("tested with a stand-in forge only; no Hub has followed a real repository this way yet")),
  hub("What Loki learned in a repository and what it may do alone there, tried, allowed or taken back by a person", "live", "the Knowledge tab of a repository; GET /v1/learning", codeOnly("New. Shown with made-up records only; no note has been tried and no kind allowed on a real repository yet.")),
  feat("One change in every repository: find the ones it applies to with the lines as evidence, try a few, approve the way once, carry it through the rest in dependency order", "loki wide \"<change>\"; loki wide show, scope, go, way, again, stop, undo, look, ready, diff", codeOnly("a stand-in company of local repositories and a stub model; no trial on real repositories yet")),
  hub("One change in every repository, started from Work, followed on one board and decided on Needs you", "live", "POST /v1/wide, GET /v1/wide; the Wide change page in the Hub", codeOnly("a stand-in company of local repositories and a stub model; no trial on real repositories yet; runs start on the machine that holds the checkouts")),
  feat("A pull request that is behind its target is brought up to date and checked again, with one comment on the new head", "loki address <pr> --update --post; POST /v1/changes/:id/update", codeOnly("new; shown against a local bare repository and a stand-in run, no real pull request has been updated")),
  feat("Loki looks after an app: each problem your monitoring reports becomes one piece of work that proposes a fix, and a day after the fix is live it says whether the problem stopped", "loki deploy watch <target> --on; the app's card in the Hub", codeOnly("new; shown with a stand-in alert sender only, no real monitoring has called it")),
  feat("What a run costs: a quote before it starts, from runs here or in other projects or none at all, what it has cost while it goes, and what the money bought at the end", "loki estimate; the start box and the run page in the Hub", codeOnly("new; shown on made-up runs only")),
  feat("Who steps in when a model stops answering: the order in the policy file, and one yes for each new host the code would be sent to", "model_policy in loki.yaml; Settings in the Hub; loki doctor --model <name> --yes-stand-in", codeOnly("new; shown with stand-in models only")),
  feat("GitLab and Forgejo as code hosts, on their own site or on a server of yours", "LOKI_GITLAB_TOKEN, LOKI_FORGEJO_TOKEN, LOKI_CODE_HOSTS; loki doctor --repo --name-host <system>", codeOnly("new; checked against local answerers, no real server has been called")),
  feat("Several Hubs of one Helm release or one ECS service on one Postgres database, with its address read from a Secret", "controlplane.database.existingSecret in deploy/helm/autonomi; deploy/ecs/control-plane-task.json", codeOnly("new; the chart renders, no cluster or ECS service has run it")),
  feat("A Hub that sleeps wakes on a schedule, reads its job files and fires what is due once", "jobs.wake in the Helm chart (cronjob-jobs.yaml)", codeOnly("new; the chart renders, no cluster has run it")),
  feat("A rounds record: how many times work went back to the builder, what each round raised, closed and declined, and its size against the starting commit, read in the Hub's Rounds fold", "rounds.json in the run folder; story.rounds in the seal event", codeOnly("new; shown from made-up seal events, no real run has been read")),
  feat("Where a finding that holds a change points: the file, the line and a quoted line, read in the Hub", "story.findings in the seal event", codeOnly("new; shown from made-up seal events, no real run has been read")),
  feat("The asked reader: the acceptance line check also names an asked part with no code, code that does something else, or behaviour taken away beside it; it holds the label only when two readings quote both sides, and it never gives VERIFIED", "LOKI_E10_ASKED_READER=0 turns it off; asked in the receipt", codeOnly("new; shown from made-up seal events and a stand-in model, no real run has been read")),
  feat("The odd input mark: a call that reported far more input than Loki sent, noted beside the cost and never changing it", "story.odd_input in the seal event", codeOnly("new; shown from made-up seal events, no real run has been read")),
  feat("A read-only look into the repository before a yes to a proposal or an imported finding", "Look into this first on the Hub; POST and GET /v1/looks", codeOnly("new; written against a stand-in reader, no real model session has been started from the Hub")),
  feat("A look into a repository that only a runner has, sent through the work queue", "Look into this first on the Hub; queue items of kind look", codeOnly("new; written against a stand-in reader, no runner on a second machine has read one")),
  feat("Comments on a waiting pull request, in Needs you: how many people with write access wrote since Loki last answered, the newest words, and one press that sends Loki on with them (GitHub, for runs that came from an issue)", "Act on the comments, on the card in Needs you", codeOnly("new; written against a stand-in GitHub, no real pull request has been read")),
  feat("A failed proof check measured twice, a flickering one handed to the session that wrote it", "automatic in loki start", codeOnly("typecheck only; no run has taken this path")),
  feat("Tests that fail or give two results on the base commit, kept for the repository and said to the next run's sessions", "automatic in loki start on an issue; loki knowledge", codeOnly("typecheck only; no run has kept or read one")),
  feat("A session gone back to after a long wait keeps its context for an hour", "automatic when loki start goes back to a session after more than five minutes and less than sixty; LOKI_E10_CACHE_TTL", codeOnly("typecheck only; not seen on a real run")),
  feat("Go on when people write on Loki's pull requests, where the standing take is told to, inside the same number a day", "Standing take in the Hub; PUT /v1/backlog/take comments", codeOnly("stand-in only; no real code host was called")),
  feat("One repair after Loki took a change back from a live place, off until a person turns it on, and never a repair of a repair", "Repair after a take-back in Settings; Delivery in the Hub", codeOnly("new; no real take-back has started one")),
  feat("Safe fixes of known holes started by the rule, up to the number a day a person wrote in it", "Safe fixes Loki starts by itself each day, in the rule on Known holes; PUT /v1/holes/rule fix_safe_a_day", codeOnly("new; written against made-up scans, no real fix has been started by a rule")),
  feat("A watched number that reads itself one window after its change went live, with the time taken from delivery", "Watched numbers in the Hub; the switch numbers", codeOnly("new; no real source has been read by itself")),
  feat("Versions of the repositories on the Hub's machine read again every six hours, and the repositories that stopped meeting a rule named", "Versions in the Hub; GET /v1/estate fell", codeOnly("new; written against made-up checkouts")),
  feat("A note you dropped stays dropped when its pull request is read again", "loki memory forget, bring-back, dropped; Drop and Bring back in Learning in the Hub; loki memory learn says how many", codeOnly("not run")),
  feat("Review words on a pull request of Loki's that was closed without merging, kept as a note that waits for a yes", "loki memory learn; Learning in the Hub", codeOnly("new; written against a stand-in GitHub, no real closed pull request has been read")),
  feat("An issue sorted as too big for one run started in parts by the standing take, after a yes to the sentence that names parts", "Standing take in the Hub; queue items with split", codeOnly("new; no runner has built one in parts from the queue")),
  feat("The owner's phone acts on a Hub on one computer: stop it, start it again, let it go on, and an answer that lets the run go on", "the cards in Needs you on a phone; POST /v1/runs/:source/:run/stop, retry and resume", codeOnly("typecheck only; no phone, no second agent and no push service was called")),
  feat("A yes from another agent and a start from the owner's phone run on the computer of a Hub with no queue", "POST /v1/a2a; POST /v1/start", codeOnly("typecheck only; no phone, no second agent and no push service was called")),
  feat("A repair that found its repository busy waits and starts when the repository is free", "Repair after a take-back in Settings; Delivery in the Hub", codeOnly("typecheck only; no phone, no second agent and no push service was called")),
  feat("The devices of the person who started work are told when it ends", "Also tell this device when work I started ends, in the Hub; PUT /v1/push/subs ends", codeOnly("typecheck only; no phone, no second agent and no push service was called")),
  feat("Work Loki started by itself says so, with one sentence why", "Started by Loki, on Work in the Hub", codeOnly("typecheck only; no phone, no second agent and no push service was called")),
  feat("Home: one box for new work, what is missing on this computer in one line, then what needs you, what runs and what just finished", "Home in the Hub", codeOnly("typecheck only; not opened in a browser yet")),
  feat("A menu of three with New work, recent work and Stop everything in sight; every older address still opens its page", "the side bar and the phone bar of the Hub", codeOnly("typecheck only; not opened in a browser yet")),
  feat("The first screen is drawn at once with the lists this browser saw last, marked with their age, and they go when the browser is signed out", "Home, Work and Repositories in the Hub", codeOnly("typecheck only; not opened in a browser yet")),
  feat("A piece of work shows the change and the picture first, one sentence of what is left and one main button; on a wide screen it stands beside its list", "the page of a piece of work in the Hub", codeOnly("typecheck only; not opened in a browser yet")),
  feat("A repository in three tabs, with its guide, safety checks, known holes, what Loki knows and what is live as one line each under About", "a repository's page in the Hub", codeOnly("typecheck only; not opened in a browser yet")),
  feat("A chat thread hears Loki's question and the true end; a start takes plain words or the issue itself", "the chat door, in the thread the work was started in", codeOnly("typecheck only; no chat system, no second repository and no sender was called")),
  feat("A goal over several repositories read as one: every repository with its parts and pull request, the order to merge, and known folders as buttons", "the goal's page in the Hub; loki status --json merge_order", codeOnly("typecheck only; no chat system, no second repository and no sender was called")),
  feat("A part of a goal in another repository runs on a runner that holds it, and the goal's pull requests link each other", "loki start --program --hub", codeOnly("typecheck only; no runner in a second repository has taken a part")),
  feat("A goal's page says where each part runs, what waits for you and whose turn it is to merge", "the goal's page in the Hub; loki status --json remote", codeOnly("typecheck only; written against made-up goals, no real runner")),
  feat("A long goal started from the Hub with its parts on runners", "Run the parts on runners, under the long goal in New work; POST /v1/start hub", codeOnly("typecheck only; no start from the Hub has sent a part to a runner")),
  feat("Talk takes a start without the repository, starts a named issue as the issue, and says a question and the end in the words of chat", "Talk in the Hub; POST /v1/talk", codeOnly("typecheck only; no chat system, no second repository and no sender was called")),
  feat("A proposal knows which repository it is about and says how its work ended", "Proposals in the Hub; GET /v1/proposals", codeOnly("typecheck only; no chat system, no second repository and no sender was called")),
  feat("A proof step and Loki's own check read the same plain output of a test run, and a failed step whose runner passed every test is marked", "loki start, the proof re-run", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A proof check that misreads its own test runner is repaired by the session that wrote it", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A suite's count read from the stream that holds the runner's summary, and a suite that could not be counted kept with its reason", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("Before a person is asked about a test that needs a database or a cache, the base commit's copy is run with the same services", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("The judges of a run read the results of Loki's own checks on the code as it is now, above what a session wrote", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("The same question asked once with its files, and a limit of Loki's own said as a note", "the result block of a run and its pull request; Work in the Hub", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A lost connection to the model provider that comes with no code is waited out like the others", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A part of a goal is handed back to the queue when its runner cannot reach the model provider", "loki queue work", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A runner that lost its sign-in to the model provider takes no work until it is signed in again, and says so", "loki queue work; Runners in the Hub", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A run that stopped while the Hub was off is asked about once, not started again as cut by the restart", "Go on after a restart in Settings; Needs you in the Hub", codeOnly("guard rows only, not run yet; no computer was restarted")),
  feat("The Hub comes back after a restart where the login helper is installed, unless a person stopped it", "loki control unattended install; Settings says what starts the Hub", codeOnly("stub legs only, not run yet; no computer was restarted")),
  feat("A change of Loki that was taken back becomes a case for the reviewer; a person confirms it and the score counts confirmed cases, one row for each model", "loki review eval propose, confirm, report", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("The reviewer's score for each model, and a yes to a taken back change as a test for the reviewer", "the Knowledge tab of a repository in the Hub", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A recurring job made from one sentence, with upkeep jobs offered by name, among them the cause of unsteady tests", "Work, Recurring in the Hub", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("Files about the product, the design and what is protected reach every review and the builder, from the base branch", "loki start; docs/PRODUCT.md, docs/DESIGN.md, docs/SECURITY.md or Also read: in REVIEW.md", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("Packages in separate folders install side by side", "loki start on a repository with two or more packages", codeOnly("guard rows only, not run yet; no real repository was installed this way")),
  feat("The session that writes Loki's proof starts from the list of files the change touches", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
  feat("A merge counts as kept only when somebody else reviewed it, or it was VERIFIED with every host check green, and nothing repaired its lines later", "loki metrics; loki runs --outcomes; Montrics in the Hub", codeOnly("guard rows only, not run yet; no reviews were read from a real host")),
  feat("How this repository reviews is learned from its reviewed pull requests and its written rules, and a change that breaks a rule is told so", "loki start", codeOnly("guard rows only, not run yet; no real repository's history was read")),
  feat("A pull request takes the repository's title form, and says first that a sign-off is asked for", "loki start", codeOnly("typecheck only; no pull request was opened this way")),
  feat("Loki's older open pull requests of an issue that are not verified are closed once a newer VERIFIED one is open, unless a person reviewed or committed to them", "LOKI_ISSUES_CLOSE_OLDER=1; loki start owner/repo#N", codeOnly("typecheck only; no pull request was closed this way")),
  feat("Many issues at once go on in the open Loki pull request of an issue, and stay when nothing moved there since the last try", "loki issues run, loki issues watch", codeOnly("unproven: stub legs only, not run yet; no real pull request was gone on with this way")),
  feat("Many issues at once skip an issue somebody else has a reviewed open pull request for", "loki issues run", codeOnly("typecheck only; no real list was read")),
  feat("A red or running host check is named first and holds the merge button", "Needs you in the Hub; loki merge policy check --pr N", codeOnly("typecheck only; no real check was read")),
  feat("The status line names what the run waits for: an install, the already-there read, the task being read, the proof session", "loki start", codeOnly("guard rows only, not run yet; no real run has shown it")),
];

/** The settings a person is supported in setting. Every other LOKI_ name in the code is internal and may change without notice. The page
 *  docs/environment-variables.md is generated from this list (bun loki-ts/scripts/gen-command-lists.ts settings), and tests/min/cli-entrypoints.sh
 *  fails when the page differs, when a name here is read by no code, or when the count of names the code reads moves without this list being looked at. */
export const SETTINGS: readonly SettingSpec[] = [
  { name: "LOKI_PROVIDER", flag: "--provider", type: "enum", values: ["claude", "opencode", ...IMAGE_PROVIDERS], unset: "the provider saved with loki provider set, else claude", desc: "Which coding provider runs the work. loki is Loki's own loop, on any model behind an API. opencode, codex, gemini and loki are unproven: no run of them has been finished and priced. Any other name exits 2 with the replacement.", group: "run" },
  { name: "LOKI_SESSION_MODEL", flag: "--session-model", type: "enum", values: ["small", "medium", "high"], unset: "medium: a Claude run uses Sonnet", desc: "Pin every session to one tier; each provider supplies its own latest model in that class. opus, sonnet and haiku are also accepted.", group: "models" },
  { name: "LOKI_PRD_FILE", type: "path", unset: "no file", desc: "Path to a spec file, in place of the argument to loki start.", group: "run" },
  { name: "LOKI_NO_RESUME", flag: "--fresh", type: "bool", unset: "a stopped run goes on from where it stopped", desc: "Set to 1 to start a new run instead.", group: "run" },
  { name: "LOKI_E10_FIX_RESUME", type: "bool", unset: "on: the plan session continues into implement", desc: "Set to 0 to start a fresh session for each step instead.", group: "run" },
  { name: "LOKI_PR_FORK", type: "bool", unset: "on: a repo you cannot push to gets your fork", desc: "Set to 0 to stop Loki pushing to your fork when you cannot push to the repo.", group: "run" },
  { name: "LOKI_RECORD_PRIOR_TEST", type: "bool", unset: "off unless the task asks for one named check", desc: "Set to 1 to record qualifying pre-existing tests for loki verify --require-prior-test. This can take extra time (docs/exit-codes.md).", group: "safety" },
  { name: "LOKI_ADDRESS_RULE_FILES", type: "bool", unset: "on: a fix that changes a rule file or a secret-named file is held", desc: "Set to 0 to let a review fix change those files (docs/git-workflow.md).", group: "safety" },
  { name: "LOKI_CONTROL_EVIDENCE_HOLDS", type: "path", unset: "no inventory", desc: "Absolute path to the private team evidence hold inventory for retention previews. Does not delete data.", group: "safety" },
  { name: "LOKI_MERGE_QUEUE_EVIDENCE_DIR", type: "path", unset: "no queue submission", desc: "Absolute directory for signed GitHub merge group evidence. A separate branch-specific queue permission is required.", group: "safety" },
  { name: "LOKI_GITHUB_QUEUE_OBSERVE", type: "bool", unset: "off", desc: "Set to 1 to check GitHub queue rules against a signed merge decision. A queue hold persists on restart. This does not submit or approve a merge.", group: "safety" },
  { name: "LOKI_QUEUE_AUTO_RECONCILE", type: "bool", unset: "off", desc: "Payment queue. Set to 1 on the local Hub to check signed payment exports at startup and every minute. Never submits a payment.", group: "safety" },
  { name: "LOKI_QUEUE_RECEIPTS_DIR", type: "path", unset: "no provider receipts", desc: "Payment queue. Private absolute directory for provider receipt exports on the Hub. Keep it separate from workers.", group: "safety" },
  { name: "LOKI_QUEUE_SETTLEMENT_ACCOUNT", type: "string", unset: "no settlement account", desc: "Payment queue. Account alias for signed provider settlement. Configure with the settlement public key on the Hub.", group: "safety" },
  { name: "LOKI_QUEUE_SETTLEMENT_PUBLIC_KEY", type: "string", unset: "no settlement signer", desc: "Payment queue. Public verification key for the settlement exporter in lowercase hexadecimal. Never set a signing key here.", group: "safety" },
  { name: "LOKI_AUDIT_OUTBOUND", type: "bool", unset: "only the usual session summary", desc: "Set to 1 on the outer worker to include per-request proxy outcomes and host:port in the run audit log. The existing Hub ingest, audit export and configured audit sinks can receive these records.", group: "safety" },
  { name: "LOKI_AUDIT_EXPECT_KID", type: "string", unset: "none: an archive check proves only that the archive is consistent", desc: "The key id you got from the signer, which verify.sh in an --audit archive requires (docs/audit-logging.md). --expect-kid does the same.", group: "safety" },
  { name: "LOKI_AUDIT_VERIFIER", type: "path", unset: "an installed loki", desc: "The program verify.sh in an --audit archive runs to check it.", group: "safety" },
  { name: "LOKI_ISOLATION", flag: "--isolation", type: "string", unset: "worktree, with Claude Code on this machine and any other agent in containers", desc: "Where a run works (worktree or checkout) and where its sessions and checks run (container or host), one or both, as worktree,container. none is checkout,host.", group: "safety" },
  { name: "LOKI_BOX_DRIVER", type: "enum", values: ["host", "container", "kubernetes"], unset: "host: LOKI_ISOLATION decides as before", desc: "Where a run's sessions run. container: each session runs in a box made through the container driver, with an end time, and its work comes back as a bundle. kubernetes: the stop and loki doctor use it; sessions stay where they are until a cluster box has its own gate. Naming host in LOKI_ISOLATION wins.", group: "safety" },
  { name: "LOKI_INSTALL_ID", type: "string", unset: "made once and kept in ~/.loki/install-id", desc: "The name this install puts on every box it makes, so a stop reaches only its own.", group: "safety" },
  { name: "LOKI_BOX_REQUIRE_ISOLATION", type: "enum", values: ["none", "container", "user-space-kernel", "microvm", "vm"], unset: "no level is required", desc: "The weakest wall a run's sessions may have; a run that would have a weaker one is refused with one line. Sessions run on this machine (none) or in a container. A level above container needs LOKI_BOX_DRIVER=container and a runtime that gives it in LOKI_BOX_RUNTIME_CLASS; any other run is refused.", group: "safety" },
  { name: "LOKI_CHECKPOINT_STORE", type: "string", unset: "checkpoints stay on this machine", desc: "Where a run's checkpoints are kept off this machine: a folder (an absolute path, for example a mounted volume) or s3://bucket/prefix. A checkpoint is scanned for secrets first; one with a secret stays on this machine.", group: "safety" },
  { name: "LOKI_ENV_STORE", type: "string", unset: "~/.loki/envs", desc: "The folder where saved set-up environments are kept.", group: "safety" },
  { name: "LOKI_PREVIEW_PORT", type: "string", unset: "a free port", desc: "The port a preview of an app listens on.", group: "safety" },
  { name: "LOKI_CHECKPOINT_S3_ENDPOINT", type: "string", unset: "the store's default address", desc: "The address of an S3-style store that is not AWS.", group: "safety" },
  { name: "LOKI_BOX_END_MINUTES", type: "int", unset: "15", desc: "Minutes a box lives before it ends by itself. A session's box is renewed while Loki watches it.", group: "safety" },
  { name: "LOKI_BOX_NAMESPACE", type: "string", unset: "the pod's own namespace", desc: "The Kubernetes namespace boxes are made in.", group: "safety" },
  { name: "LOKI_BOX_RUNTIME_CLASS", type: "string", unset: "none: a box has the container level", desc: "The Kubernetes runtime class a box uses, which sets its wall. With LOKI_BOX_DRIVER=container, the name of the Docker or Podman runtime (runsc, kata-runtime); the wall a run requires is checked against it at the start.", group: "safety" },
  { name: "LOKI_BOX_NODE_SELECTOR", type: "string", unset: "none", desc: "A JSON object of node labels a box must land on.", group: "safety" },
  { name: "LOKI_BOX_TOLERATIONS", type: "string", unset: "none", desc: "A JSON list of taints a box tolerates.", group: "safety" },
  { name: "LOKI_BOX_SANDBOX_API", type: "string", unset: "agents.x-k8s.io/v1beta1", desc: "The group and version of the sandbox object on your cluster.", group: "safety" },
  { name: "LOKI_KUBE_API", type: "string", unset: "https://kubernetes.default.svc inside a pod, else none", desc: "The address of the Kubernetes API.", group: "safety" },
  { name: "LOKI_KUBE_TOKEN_FILE", type: "path", unset: "the service account's token file in the pod", desc: "The file the Kubernetes API token is read from.", group: "safety" },
  { name: "LOKI_KUBE_CA_FILE", type: "path", unset: "the service account's ca.crt in the pod", desc: "The certificate file that proves the Kubernetes API.", group: "safety" },
  { name: "LOKI_SANDBOX_IMAGE", type: "string", unset: "loki-mode:sandbox, built once for each version of Loki", desc: "The image those containers start from, when your project needs a tool that one does not have. Build it on loki-mode:sandbox.", group: "safety" },
  { name: "LOKI_SANDBOX_ALLOW_HOSTS", type: "string", unset: "the model's endpoint and the package registries only", desc: "More hosts a session in a container may reach, separated by commas. One host for one repository can also be allowed from the run's page in the Hub.", group: "safety" },
  { name: "LOKI_SANDBOX_MEMORY", type: "string", unset: "4g", desc: "Memory for each of those containers.", group: "safety" },
  { name: "LOKI_SANDBOX_CPUS", type: "string", unset: "2", desc: "CPUs for each of those containers.", group: "safety" },
  { name: "LOKI_SANDBOX_PIDS", type: "int", unset: "256", desc: "How many processes each of those containers may hold.", group: "safety" },
  { name: "LOKI_ALLOW_UNPINNED_AGENT", flag: "--allow-unpinned-agent", type: "bool", unset: "off: an agent program that is not the one Loki was tested with is not run, except a newer Claude Code you installed yourself", desc: "Set to 1 to run it all the same; the statement then says unpinned agent.", group: "safety" },
  { name: "LOKI_SECRET_HOME", type: "path", unset: "~/.loki", desc: "The folder that holds the file secret store and its sealing key. The Helm chart sets it to a volume that outlives the pod.", group: "safety" },
  { name: "LOKI_SECRET_STORE", type: "enum", values: ["file", "keychain", "kubernetes", "command"], unset: "file", desc: "Where the values of loki deploy secrets are kept: a file under ~/.loki/secrets, the system keychain, Kubernetes, or your own vault through the program named in LOKI_SECRET_COMMAND.", group: "safety" },
  { name: "LOKI_CMD_MAX_S", type: "int", unset: "Claude Code's own limit; the same time for any other agent", desc: "Seconds one command of a session may run before it is stopped.", group: "safety" },
  { name: "LOKI_CMD_MAX_OUTPUT_BYTES", type: "int", unset: "no limit on Claude Code; 100000000 on any other agent", desc: "How much one command of a session may print before it is stopped.", group: "safety" },
  { name: "LOKI_CMD_MAX_PROCS", type: "int", unset: "no limit on Claude Code; 192 on any other agent", desc: "How many processes one command of a session may hold before it is stopped.", group: "safety" },
  { name: "LOKI_MAX_CHILD_SESSIONS", type: "int", unset: "no limit", desc: "How many child sessions one session may start. The refusal names this setting.", group: "safety" },
  { name: "LOKI_PROJECT_SETTINGS", type: "bool", unset: "off: the repo's own Claude settings are not loaded; its instruction files are put in the prompt", desc: "Set to 1 to load the repo's Claude settings too.", group: "safety" },
  { name: "LOKI_BUDGET_LIMIT", config: "budgets.per_run", flag: "--max-cost", type: "string", unset: "no cap: a run stops when it is done or makes no progress", desc: "A spend cap in USD for one run. A value Loki cannot read stops the run before it spends anything.", group: "spend" },
  { name: "LOKI_E10_EXPLAIN", type: "bool", unset: "on: one model call names the shape of the change (a call tree and a file tree) for the pull request", desc: "Set to 0 to leave the shape out; the list of changed files stays.", group: "run" },
  { name: "LOKI_E10_ULTRACODE", type: "bool", unset: "off: one session builds", desc: "Set to 1 to let the build session start many agents of its own. It costs more.", group: "run" },
  { name: "LOKI_E10_COMMIT_HOOK_BYPASS", type: "bool", unset: "off: a commit hook that refuses is obeyed", desc: "Set to 1 to commit past a hook that refuses Loki's commit.", group: "safety" },
  { name: "LOKI_E10_CAP_S", config: "budgets.run_cap_s", flag: "--max-duration", type: "int", unset: "no cap", desc: "A run time cap in seconds.", group: "spend" },
  { name: "LOKI_RUN_DEADLINE_S", flag: "--max-time", type: "int", unset: "no limit", desc: "An outer wall-clock limit in seconds that the run finishes inside, sealing what is done with a draft pull request.", group: "spend" },
  { name: "LOKI_PLAN_WAIT", type: "string", unset: "0: the build starts at once; 10m for a long goal started from the Hub or by a queue worker", desc: "How long a long goal shows its plan and waits for your changes when nobody is at a terminal: a time such as 30s, 10m or 2h, or go to hold it until you say go.", group: "run" },
  { name: "LOKI_PR_AUTHOR", type: "string", unset: "me, or pr.author in loki.yaml", desc: "Who opens the pull request: me or bot.", group: "run" },
  { name: "LOKI_PROOF_ON_PR", type: "bool", unset: "off", desc: "Publish the proof on the pull request: set to 1 for one comment that follows the head commit, written with your own gh.", group: "run" },
  { name: "LOKI_ISSUES_CLOSE_OLDER", type: "bool", unset: "off: they are named in the new pull request and left open", desc: "Close older pull requests of the same issue that are not verified: set to 1. Only a verified one closes them.", group: "run" },
  { name: "LOKI_PR_FOOTER", type: "string", unset: "on", desc: "Set to 0 to leave the Built with Loki Mode line out of the pull request.", group: "run" },
  { name: "LOKI_PR_PUSH_TIMEOUT_MS", type: "string", unset: "50000", desc: "How long one push or pull request call may take, in milliseconds.", group: "run" },
  { name: "LOKI_E10_ISSUE_CAP_FACTOR", type: "string", unset: "1.5", desc: "How much more time a whole-issue run gets than its plan sizes, from 1 to 4.", group: "run" },
  { name: "LOKI_E10_ISSUE_MIN_CAP_S", type: "string", unset: "2400", desc: "The least time a whole-issue run is sized to, in seconds; 0 turns the floor off.", group: "run" },
  { name: "LOKI_UNIT_USD_PER_MTOK", type: "string", unset: "15", desc: "The price per million tokens that turns a unit spec's token cap into a spend line.", group: "spend" },
  { name: "LOKI_E10_HYGIENE_BOX_MS", type: "string", unset: "20000", desc: "How long the review waits for git to say which added files are ignored, in milliseconds.", group: "run" },
  { name: "LOKI_E10_REVIEW_BOX_S", type: "string", unset: "no limit", desc: "How long one review may take, in seconds.", group: "run" },
  { name: "LOKI_STATUS_PROBE_TIMEOUT_MS", type: "string", unset: "10000", desc: "How long loki status waits for the health address of a deploy, in milliseconds.", group: "run" },
  { name: "LOKI_ISSUES_GH_TIMEOUT_MS", type: "string", unset: "120000", desc: "How long one gh call of an issues run may take, in milliseconds.", group: "run" },
  { name: "LOKI_MODEL_ROUTE", type: "string", unset: "the Claude models", desc: "Route the Claude harness to another model: kind is openrouter, ollama, lmstudio, llamacpp, vllm or custom.", group: "models" },
  { name: "LOKI_MODEL_BASE_URL", type: "string", unset: "none", desc: "The base URL a custom route needs.", group: "models" },
  { name: "LOKI_MODEL_OVERRIDE", type: "string", unset: "the provider's own choice", desc: "Use this model for every session. A route such as ollama/qwen3-coder works too.", group: "models" },
  { name: "LOKI_ACP_MODEL", flag: "--model", type: "string", unset: "the first model the catalog lists for that agent", desc: "The model id for codex, gemini and Loki's own loop, for example openrouter/deepseek/deepseek-v3.2 (docs/coding-agents.md).", group: "models" },
  { name: "OPENAI_BASE_URL", type: "string", unset: "OpenAI's own address", desc: "Your own model server, with its /v1, for --provider loki and codex. A model id that names no provider goes there; its key, if it has one, is OPENAI_API_KEY.", group: "models" },
  { name: "LOKI_OPENCODE_MODEL", flag: "--model", type: "string", unset: "opencode's own choice", desc: "The model id passed to opencode, for example openrouter/deepseek/deepseek-v3.2.", group: "models" },
  { name: "LOKI_ALLOW_AGENT_GITHUB_TOKEN", type: "bool", unset: "off: the GitHub tokens in your environment are withheld from the agent", desc: "Set to 1 to give the agent those tokens.", group: "safety" },
  { name: "LOKI_GITHUB_ACCESS", type: "string", unset: "off: how far the sign-in reaches is not checked before work", desc: "Set to repo to refuse work on a GitHub repository when the gh sign-in is known to reach further than that repository, or its reach cannot be read.", group: "safety" },
  { name: "LOKI_HUB_REGION", type: "string", unset: "the Hub does not say where it is", desc: "Set on a Hub to the region its database is in. An organisation pinned with loki control tenancy org region is refused by a Hub anywhere else.", group: "safety" },
  { name: "LOKI_ENTERPRISE", type: "bool", unset: "off", desc: "Set to true for a company install: usage reports turn off (docs/PRIVACY.md), and a run does not start when the Hub it names cannot say which model endpoints are allowed (docs/network-security.md).", group: "safety" },
  { name: "LOKI_BROWSER", type: "path", unset: "a browser installed on this computer, else Loki's own", desc: "The browser program Loki opens pages with, built on the Chromium engine (docs/visual-evidence.md).", group: "run" },
  { name: "LOKI_AIRGAP", type: "bool", unset: "off", desc: "Set to true where nothing may leave the machine (docs/air-gapped.md).", group: "safety" },
  { name: "LOKI_TELEMETRY_DISABLED", type: "bool", unset: "usage and outcome reports on unless disabled", desc: "Set to true to make sure no usage reports are sent, even after loki telemetry on. DO_NOT_TRACK=1 does the same.", group: "safety" },
  { name: "LOKI_RECEIPT_SIGNING_KEY", type: "string", unset: "a key made on first run", desc: "The Ed25519 private key that signs receipts, as PEM text. LOKI_RECEIPT_SIGNING_KEY_FILE names a file instead.", group: "safety" },
  { name: "LOKI_SIGSTORE_CONFIG", type: "string", unset: "the public Sigstore for a public repository; a private one is not signed", desc: "The signing config (JSON) of your own Sigstore, as a repository variable the sign job reads (docs/verify-pr.md).", group: "safety" },
  { name: "LOKI_CONTROL", type: "bool", unset: "on", desc: "Set to 0 to turn the Control Plane off: runs are not shipped to it and loki control starts nothing.", group: "hub" },
  { name: "LOKI_CONTROL_TOKEN", type: "string", unset: "the Hub makes one and keeps it in ~/.loki/control/token", desc: "The token every call to the Hub carries, and the one a Hub that is not on loopback requires. Never printed.", group: "hub" },
  { name: "LOKI_ACTOR", type: "string", unset: "the account whose token file it is, or service:hub-token under LOKI_CONTROL_TOKEN", desc: "The name your actions in the Hub are recorded under. Set it where the Hub starts (docs/authentication.md).", group: "hub" },
  { name: "LOKI_CONTROL_DB", flag: "--db", type: "path", unset: "~/.loki/control/control.db", desc: "Where the Hub keeps its data: a SQLite file for one person, or postgres://user@host/database for a team, which several Hubs and runners write to at once (the password can stay in PGPASSWORD or ~/.pgpass).", group: "hub" },
  { name: "LOKI_CONTROL_REQUIRE_POSTGRES", type: "bool", unset: "0", desc: "Set to 1 to refuse Hub startup unless the database URL names a PostgreSQL host and database. Both Helm charts set this when using an external database.", group: "hub" },
  { name: "LOKI_TENANCY", type: "bool", unset: "on", desc: "Set to 0 to turn organisations, roles and scoped tokens off: only the owner token is then answered (docs/authentication.md).", group: "hub" },
  { name: "LOKI_INCIDENT_DIR", type: "path", unset: "enterprise incident reads off", desc: "Private directory for one [signed incident enrollment](DEPLOYMENT.md#read-an-enterprise-payment-incident). The local Hub also needs the operator key pin and a live App connector.", group: "hub" },
  { name: "LOKI_INCIDENT_KEY_SHA256", type: "string", unset: "no trusted incident operator", desc: "SHA-256 of the enrolled operator's public PEM file, supplied independently to the deployment process and local Hub.", group: "hub" },
  { name: "LOKI_HUB_GOALS", type: "bool", unset: "off", desc: "Set to 1 on an authorized Hub to allow scoped operator intake and local owner approval for [private goal assignments](DEPLOYMENT.md#run-a-private-local-goal-assignment).", group: "hub" },
  { name: "LOKI_HUB_GOAL_WRITERS", type: "bool", unset: "off", desc: "Set to 1 with LOKI_HUB_GOALS to offer a declared writer workspace and enable local rehearsal for single repositories and declared writers. Single-repository intake needs only LOKI_HUB_GOALS. Leave this switch off for a read-only peer.", group: "hub" },
  { name: "LOKI_HUB_GOAL_RECEIVER", type: "string", unset: "off", desc: "Private Hub opt-in for one writable repository and one pinned read-only peer on the same GitHub host, organisation and project. Requires LOKI_HUB_GOALS=1 and writers off. The peer owner installs its revision separately. See the [scoped JSON format](DEPLOYMENT.md#opt-into-a-read-only-peer).", group: "hub" },
  { name: "LOKI_HUB_GOAL_OBSERVER", type: "string", unset: "local rehearsal is unmeasured", desc: "Before intake, configure the exact organisation, project, ordered repositories, observer public key and local target using the [scoped JSON format](DEPLOYMENT.md#configure-independent-observation-for-a-writer-workspace). Only a read-only peer requires receiver_sha256 from New work. Keep the private key off the Hub.", group: "hub" },
  { name: "LOKI_SLACK_CHANNELS", type: "string", unset: "no channel is connected", desc: "Slack channels Loki listens in and the repository each is for, as C012=acme/api,C034=acme/web (docs/runner.md).", group: "hub" },
  { name: "LOKI_SLACK_APPROVERS", type: "string", unset: "nobody can approve from chat", desc: "Slack user ids that may approve what holds a run, separated by commas.", group: "hub" },
  { name: "LOKI_LINEAR_TEAMS", type: "string", unset: "no team is connected", desc: "Linear teams whose tickets can start work and the repository each is for, as ENG=acme/api.", group: "hub" },
  { name: "LOKI_LINEAR_APPROVERS", type: "string", unset: "nobody can approve from the tracker", desc: "Linear user ids that may approve what holds a run, separated by commas.", group: "hub" },
  { name: "LOKI_LINEAR_LABEL", type: "string", unset: "loki", desc: "The ticket label that starts work.", group: "hub" },
  { name: "LOKI_VPR_MEMORY", type: "string", unset: "2g, more for a large repository, 4g for an install", desc: "Memory for the container the verify check runs tests in, for example 2g or 1536m (docs/verify-pr.md).", group: "support" },
  { name: "LOKI_VPR_CPUS", type: "int", unset: "2", desc: "CPUs for that container.", group: "support" },
  { name: "LOKI_VPR_DISK", type: "string", unset: "1g, more for a large repository", desc: "Size of that container's work folder.", group: "support" },
  { name: "LOKI_VPR_TIMEOUT", type: "int", unset: "900", desc: "Seconds one test run in that container may take, from 1 to 3600.", group: "support" },
  { name: "LOKI_VPR_IMAGE", type: "string", unset: "the pinned image Loki pulls once", desc: "A container image already on the machine, in place of that one.", group: "support" },
  { name: "LOKI_TRACE_ENDPOINT", type: "string", unset: "no trace is sent", desc: "The address of a trace collector (OTLP over HTTP) as JSON, or protobuf when it refuses JSON or `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL` is http/protobuf. Loki sends the run, its stages, sessions, model calls, tools, checks, outside acts and what became of its build (a deploy, a yes, a take-back) as spans: names, times, cost and labels only, never a task, a file path or a command's text. A span the collector could not take for now is kept and sent at the next loki start. LOKI_OTEL_ENDPOINT, its older name, still works, and one line says to set this one. No session is given this value.", group: "safety" },
  { name: "LOKI_TRACE_FILE", type: "string", unset: "no copy is written to a folder", desc: "A folder. Loki writes the same spans there as OTLP JSON lines (traces.jsonl), with or without a collector. No session is given this value.", group: "safety" },
  { name: "LOKI_TRACE_HEADERS", type: "string", unset: "none", desc: "Headers sent with each trace request, as name=value pairs separated by commas. When unset, `OTEL_EXPORTER_OTLP_TRACES_HEADERS` is read (only with `LOKI_TRACE_ENDPOINT` set), else `OTEL_EXPORTER_OTLP_HEADERS`. All are treated as secrets: kept out of every session.", group: "safety" },
  { name: "LOKI_TRACE_LINK", type: "string", unset: "no link is shown", desc: "A https address with {trace_id} in it, where the Hub links a run's trace.", group: "hub" },
  { name: "LOKI_CHAT_ADAPTER", type: "enum", values: ["slack", "stand-in"], unset: "slack, once it is connected in Settings", desc: "Which chat adapter the Hub answers through.", group: "hub" },
  { name: "LOKI_CHAT_SLACK_SIGNING_SECRET", type: "string", unset: "no inbound chat message is accepted", desc: "The secret that proves an inbound chat message. A key pasted in the Hub (Settings, Connections, Chat) is used first.", group: "hub" },
  { name: "LOKI_CHAT_SLACK_TOKEN", type: "string", unset: "no answer is posted", desc: "The token the Hub posts answers with. A key pasted in the Hub (Settings, Connections, Chat) is used first.", group: "hub" },
  { name: "LOKI_CHAT_SLACK_APP_TOKEN", type: "string", unset: "no listening connection is opened", desc: "The app token for a Hub with no public address: the Hub opens the connection and listens on it. A key pasted in the Hub (Settings, Connections, Chat) is used first.", group: "hub" },
  { name: "LOKI_TOOL_DOOR_URL", type: "string", unset: "set by Loki for a run that may call company tools", desc: "The address on this machine where a building session finds the company tools.", group: "hub" },
  { name: "LOKI_CHAT_STAND_IN_URL", type: "string", unset: "none", desc: "The address the stand-in chat adapter posts to.", group: "hub" },
  { name: "LOKI_REVIEW_CARES_WHOLE", type: "bool", unset: "what fits beside the review rules in one review", desc: "Set to 1 to read long files about what the repository cares about whole, in more reviews of the same change.", group: "spend" },
  { name: "LOKI_UNDO", type: "bool", unset: "off: an undo is planned and listed, never applied", desc: "Set to 1 to let loki undo and loki wide undo take a change back on this machine.", group: "safety" },
  { name: "LOKI_WATCH", type: "bool", unset: "on: a session's counts are read after it ends", desc: "Session guard. Set to 0 to stop the watch that counts refused hosts, denied commands and credential reads for each session.", group: "safety" },
  { name: "LOKI_WATCH_PAUSE_AT", type: "string", unset: "no hard rule", desc: "Session guard. Pause a run when a count reaches a value, as name=count pairs separated by commas, for example refused_requests=3,credential_reads=1.", group: "safety" },
  { name: "LOKI_WATCH_STOP_AT", type: "string", unset: "no stop rule", desc: "Session guard. Stop a run on the Hub when a count reaches a value, as name=count pairs separated by commas, for example far_edits=5,credential_reads=1. With no Hub, or when the Hub refuses, the run pauses.", group: "safety" },
  { name: "LOKI_DEBUG", type: "bool", unset: "off", desc: "Set to 1 to see the technical details (the stack) behind a line that says something stopped.", group: "support" },
  { name: "LOKI_NO_UPDATE_CHECK", type: "bool", unset: "on", desc: "Set to 1 to skip the check for a newer release.", group: "support" },
  { name: "LOKI_NO_COMPLETIONS", type: "bool", unset: "completions are installed on the first terminal run", desc: "Set to 1 to skip installing shell completions.", group: "support" },
  { name: "LOKI_TS_ENTRY", type: "path", unset: "the bundled program", desc: "Run a different built loki.js, for a custom build or a test.", group: "support" },
];

const GROUP_TITLE: Record<SettingSpec["group"], string> = { run: "Running a change", spend: "Spend and time", safety: "Safety", models: "Models and providers", hub: "The Hub", support: "Support" };

/** docs/environment-variables.md, whole. `names` is how many LOKI_ names the code reads (counted by the generator, never typed). */
export function renderSettingsPage(names: number): string {
  const out = ["# Settings", "", "Generated from `SETTINGS` in `loki-ts/src/cli/registry.ts` by `bun loki-ts/scripts/gen-command-lists.ts settings`. Do not edit by hand: a test fails when this page differs from that list.", "",
    `These ${SETTINGS.length} are the settings Loki supports. The code reads ${names} \`LOKI_\` names in all; a name not on this page is either described on the page of its own feature or is internal and may change in any release. A flag or a \`loki.yaml\` key that sets the same thing is named in the row, and a flag wins over the variable. Other pages describe the names that only matter to one feature, next to that feature.`, ""];
  for (const g of Object.keys(GROUP_TITLE) as SettingSpec["group"][]) {
    const rows = SETTINGS.filter((s) => s.group === g);
    if (rows.length === 0) continue;
    out.push(`## ${GROUP_TITLE[g]}`, "", "| Variable | Also set by | When unset | What it does |", "| --- | --- | --- | --- |");
    for (const s of rows) {
      const also = [s.flag ? `\`${s.flag}\`` : "", s.config ? `\`${s.config}\`` : ""].filter(Boolean).join(", ") || "-";
      out.push(`| \`${s.name}\` | ${also} | ${s.unset} | ${s.desc}${s.values ? ` One of: ${s.values.join(", ")}.` : ""} |`);
    }
    out.push("");
  }
  return out.join("\n");
}

export function classOf(c: CmdSpec): CmdClass {
  return c.cls ?? "HIDE";
}

/** Order of the core commands on the front page and in generated docs. */
export const CORE_ORDER = ["start", "chat", "status", "verify", "receipt", "stop", "undo", "deploy", "doctor", "config", "control"] as const;

/** Commands shown in completions and help: the KEEP class, nothing else, in CORE_ORDER. */
export function visibleCommands(): CmdSpec[] {
  const rank = (c: CmdSpec): number => { const i = (CORE_ORDER as readonly string[]).indexOf(c.name); return i < 0 ? CORE_ORDER.length : i; };
  return REGISTRY.filter((c) => c.cls === "KEEP").sort((a, b) => rank(a) - rank(b));
}

/** One short line for a command: its description up to the first semicolon or bracket. */
export function blurb(text: string, max = 78): string {
  const cut = text.split(/;| \(|\. /)[0]!.trim();
  return cut.length <= max ? cut : `${cut.slice(0, max - 1).trimEnd()}...`;
}

const TOPICS: Record<string, string> = {
  providers: `Providers

Supported providers: claude (Claude Code CLI, or an Anthropic API key through
the Agent SDK), opencode (any model, including OpenRouter), codex and gemini
(in a container, through the Agent Client Protocol), and loki (Loki's own loop,
any model behind an API, in a container). No run of any but claude has been
finished and priced here yet. docs/coding-agents.md says what each one needs.
  loki provider list           Providers and install status
  loki provider set opencode   Switch provider (${[...VALID_PROVIDERS].join(", ")})`,
  "exit-codes": `Exit codes

  0   success
  1   failure
  2   usage error (unknown command, bad flag)
  3   missing component

Severity rises with the code: a bigger number is never better news.
Per-command contracts: docs/exit-codes.md`,
};

const rows = (cmds: readonly CmdSpec[]): string[] => cmds.map((c) => `  ${c.name.padEnd(10)} ${blurb(c.desc)}`);

/** `loki help`, `loki help all`, `loki help renamed` and the topics, all from this registry. Null for a word that is none of them. */
/** The first screen's two flows and free doors (#920). docs/QUICKSTART.md and docs/index.html carry these lines word for word (tests/min/newcomer-path.sh reads them from here). */
export const FIRST_SCREEN: readonly string[] = [
  "Two ways in:",
  "- An issue to a pull request: loki start owner/repo#123",
  '- An idea to a running app proved line by line: loki start "<idea>", then loki app-proof run (a live preview link: loki deploy --help; not yet tried on a real account)',
  'Free doors, no model call: loki verify-pr owner/repo#123 checks any pull request in a container (needs Docker), and the loki-seal plugin refuses "done" while tests are red (Claude Code only).',
  "Windows: not tested; use WSL.",
];
export function renderHelp(version: string, topic = ""): string | null {
  const head = `Loki Mode v${version}`;
  if (topic === "") {
    return [head, "", "In a project folder, run loki onboard to inspect it without running its code.", 'Start here: loki doctor --fix, then loki "<goal>".', "", ...FIRST_SCREEN, "", ...rows(visibleCommands()), "",
      "Default spend cap per run: none. Set one with --max-cost USD.",
      `loki <command> --help | loki help all`, `loki help <topic> (${Object.keys(TOPICS).join(", ")})`, "docs: https://www.autonomi.dev/docs"].join("\n") + "\n";
  }
  if (topic === "all") {
    const hidden = REGISTRY.filter((c) => c.cls === "HIDE" && !["internal", "completion", "__complete", "help", "version"].includes(c.name)).map((c) => c.name);
    return [head, "", ...rows(visibleCommands()), "", "Integration and maintenance (hidden from the front page; they keep working):", `  ${hidden.join(" ")}`, "",
      "Old names and removed commands: loki help renamed. Every option of start: loki start --help.", "",
      "Environment variables an operator would set: docs/environment-variables.md", "Cost controls: docs/cost-controls.md"].join("\n") + "\n";
  }
  if (topic === "renamed" || topic === "aliases") {
    const line = (c: CmdSpec): string => `  ${c.name.padEnd(12)} ${c.migrate ?? ""}`;
    return [head, "", "Still work for now; use the command on the right:", ...REGISTRY.filter((c) => c.cls === "FOLD").map(line), "", "Removed (exit 2 with the reason):", ...REGISTRY.filter((c) => c.cls === "REMOVED").map(line)].join("\n") + "\n";
  }
  return TOPICS[topic] ? `${TOPICS[topic]}\n` : null;
}

/** `loki <path> --help` for a command whose own code takes no help flag (bin/loki _loki_registry_help). Null when the registry has no such path. */
export function renderCommandHelp(path: readonly string[]): string | null {
  let c = findCommand(path[0] ?? "");
  if (!c) return null;
  // Words past the last registered subcommand are arguments (`rollback to <id>`): the page is the command's.
  let used = 1;
  for (const word of path.slice(1)) {
    const next: CmdSpec | undefined = c.subcommands?.find((x) => x.name === word);
    if (!next) break;
    c = next; used++;
  }
  path = path.slice(0, used);
  const subs = c.subcommands ?? [];
  const flags = [...(c.flags ?? []), ...GLOBAL_FLAGS];
  const list = (title: string, items: [string, string][]): string[] => (items.length ? ["", title, ...items.map(([n, d]) => `  ${n.padEnd(22)} ${d}`)] : []);
  return [`loki ${path.join(" ")} - ${c.desc}`, "", `Usage: loki ${path.join(" ")}${subs.length ? " <subcommand>" : ""} [options]`,
    ...list("Subcommands:", subs.map((s) => [s.name, blurb(s.desc)])),
    ...list("Options:", flags.map((f) => [f.placeholder ? `${f.name} ${f.placeholder}` : f.name, f.desc])),
    ...(c.example ? ["", `Example: ${c.example}`] : [])].join("\n") + "\n";
}

export function allNames(c: CmdSpec): string[] {
  return [c.name, ...(c.aliases ?? [])];
}

export function findCommand(name: string): CmdSpec | undefined {
  return REGISTRY.find((c) => allNames(c).includes(name));
}

/** Every path ("a" and "a b c") the registry declares, subcommands included. */
export function registryPaths(): string[] {
  const out: string[] = [];
  const walk = (c: CmdSpec, prefix: string): void => {
    const p = prefix ? `${prefix} ${c.name}` : c.name;
    out.push(p);
    for (const s of c.subcommands ?? []) walk(s, p);
  };
  for (const c of REGISTRY) walk(c, "");
  return out;
}

export function levenshtein(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

/** Closest of `names` within distance 2 (ties keep the first), else undefined. */
export function suggestWord(typo: string, names: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestD = 3;
  for (const n of names) {
    const d = levenshtein(typo, n);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
}

/** Words a person types every day that are not on the front page. */
const EVERYDAY = ["version", "update", "help"];

/** The closest live command (core, hidden or alias) within distance 2, offered only when it is a core or an everyday one: a hidden or renamed name is never suggested. */
export function suggestCommand(typo: string): string | undefined {
  const live = REGISTRY.filter((c) => c.cls === "KEEP" || c.cls === "HIDE").flatMap((c) => allNames(c)).filter((n) => !n.startsWith("-"));
  const best = suggestWord(typo, live);
  if (best === undefined) return undefined;
  return visibleCommands().some((c) => allNames(c).includes(best)) || EVERYDAY.includes(best) ? best : undefined;
}

/** Words bin/loki routes before the registry is consulted (autonomy/route.sh). */
const PRE_DISPATCH = ["route"];

/**
 * A goal is free text. A one-argument goal like "status --help", "config path" or
 * "route start fix-the-bug" is a command typed inside quotes: its first word is a
 * known command or alias and its second word is a flag, or (in at most three
 * words) one of that command's subcommands or another command. Returns that
 * command name, else null.
 */
export function commandShapedGoal(text: string): string | null {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return null;
  const first = words[0]!.toLowerCase(), second = words[1]!.toLowerCase();
  const hit = findCommand(first);
  if (!hit && !PRE_DISPATCH.includes(first)) return null;
  const subs = new Set<string>();
  const walk = (c: CmdSpec): void => { for (const s of c.subcommands ?? []) { allNames(s).forEach((n) => subs.add(n)); walk(s); } };
  if (hit) walk(hit);
  const commandWord = (w: string): boolean => findCommand(w) !== undefined || PRE_DISPATCH.includes(w);
  if (second.startsWith("-")) return first;
  // "update docs for the new API" is a goal; "config path" and "route start fix-the-bug" are commands: a word-for-word command line stays short.
  return words.length <= 3 && (subs.has(second) || commandWord(second)) ? first : null;
}

/** The programs that stay up between runs. The bundle loads its parts on demand, so without a copy an install over a worker takes away the part that
 *  reports a finished run. They read their own parts from the copy; each run they start comes from the install and makes its own choice. */
export function staysUp(argv: readonly string[]): boolean {
  const [cmd, verb] = argv;
  if (argv.includes("--help") || argv.includes("-h")) return false;
  if (cmd === "queue") return verb === "run" || verb === "work" || verb === "work-pinned" || verb === "campaign";
  if (cmd === "runner") return verb === "start" || verb === "listen";
  if (cmd === "issues") return verb === "watch";
  return cmd === "slack" && verb === "serve";
}
