#!/usr/bin/env bun
// Splits the three files almost every feature edits (the command registry, the Hub's client calls, the Hub's route rights) into one file
// per feature, and leaves the old file gathering them under the same import path. It moves whole declarations by name from whatever version
// of the files it finds, and stops before writing anything when a listed declaration is gone or a new one has no home (add it to HOMES).
//   bun scripts/dev/split-registration.ts                      write the split
//   bun scripts/dev/split-registration.ts --check              before the split: plan it in memory and prove nothing changes
//   bun scripts/dev/split-registration.ts --check --base REV   after the split: prove the working tree equals REV (default HEAD)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type * as TS from "../../loki-ts/node_modules/typescript";

const ROOT = resolve(import.meta.dir, "../..");
const ts = require(join(ROOT, "loki-ts/node_modules/typescript")) as typeof TS;

const stop = (why: string): never => {
  console.error(`split-registration: ${why}`);
  process.exit(1);
};

// ---- Where every declaration goes. "" is the old file itself. ----
type Kind = "commands" | "client" | "rights";
interface Target { kind: Kind; file: string; ext: "" | ".ts"; homes: Record<string, string> }

const TARGETS: Target[] = [
  {
    kind: "commands", file: "loki-ts/src/cli/registry.ts", ext: "",
    homes: {
      "": "ROLLBACK_ACTION ROLLBACK_LIMITS rollbackPrompt evidenceOf GLOBAL_FLAGS REGISTRY SettingSpec FeatureState FeatureSpec CONTROL_UI START_TESTS NOT_BUILT RUNNER_STUB ENTRY_STUB hub feat FEATURES SETTINGS GROUP_TITLE renderSettingsPage classOf CORE_ORDER visibleCommands blurb TOPICS rows FIRST_SCREEN renderHelp allNames findCommand registryPaths levenshtein suggestWord EVERYDAY suggestCommand PRE_DISPATCH commandShapedGoal staysUp",
      spec: "CmdClass DynKind ValueType FlagSpec PositionalSpec CmdSpec EvidenceClass Evidence EVIDENCE_WORD EXPERIMENTAL_HEADING NO_EVIDENCE realRun suite codeOnly bool json str dyn sub port dbFlag noWait fromSource runId cmd AWAY_FLAGS ISSUES_RUN_SUITE",
      "commands/control": "FLEET_STOP_FLAGS",
      "commands/queue": "workerIdentityPins",
      "commands/start": "startFlags",
      "commands/verify": "LABEL_VERSION_FLAG",
      "commands/wide": "widePlan",
    },
  },
  {
    kind: "client", file: "packages/control-plane/ui/src/api.ts", ext: "",
    homes: {
      // Sign-in, the one read, writes, retries, access checks and downloads share mutable state, so they stay together.
      "client/core": "base TOKEN_KEY authToken keepToken followSignIn dropToken moving moveToken authHeaders HttpError ErrorParts WHO partsOf RESTART missingSentence explainHttp refusalSentence printed keepCommand commandSaid failIfNotOk READ_TIMEOUT_MS KEPT_ANSWERS ReadOptions Answer Flight flights answers opened writes answersFor polled accessRevision forgetAnswers recordMoved within write send start ask open get sendJson postJson RETRY_PATH PendingRetry pendingRetries preparingRetries RETRY_STORAGE RETRY_TTL retryMessage forgetRetries retryDigest readRetry newRequestId postRetry prepareRetry StartAck ViewFilter filterQs WhoAmI probeWhoami OWNER_ONLY RUN_FILE APP_CHECK WHOLE_ORG scopedSignIn Rights signedAs revision rights ownsHub checkAccess refuseOwnerOnly whoamiWith saveBlob saveExport downloadFile runPath notServed unreachable",
      "client/runs": "Verdict Lowered RunRow RunsResponse TimelineStage RunDetailResponse RunFilters RunStatement postAnswer RunAnswer RunAnswers getAnswers deleteRun AcceptanceRow PromiseView RunDetail getRunDetail listAllRuns stopRun continueRun remarkRun QuestionCard PlainHold resumeRun MergeState Delivery",
      "client/service": "Health getHealth ServiceRestart ServiceInfo getService restartService stopService",
      "client/start": "RoleModels StartOptions startRun StartRequestState getStartRequest DurableStartReceipt getStartReceipt",
      "client/repos": "RepoCountsAnswer ReposResponse getRepos Workspace getWorkspace RepoKnowledge getKnowledge ImportedRun getImported",
      "client/learning": "Tally CandidateView LoopView EarnRecord AloneKind AloneLine AloneState PeopleRecord Learning getLearning OfflineLearningObservation getOfflineLearning LearningDone NoteSaid approveReviewNote takeBackReviewNote dropReviewNote bringBackReviewNote confirmReviewCase tryLesson acceptLesson refuseLesson takeBackLesson allowAlone takeBackAlone",
      "client/providers": "ProviderRow getProviders",
      "client/pr_state": "PrStateEntry PrStates getPrState",
      "client/changes": "ChangeRow ChangeFact ChangeDetail getChange",
      "client/sign_in": "tokenWorks Viewer getMe putMe signOut currentSessionId Door noDoor publicCall isRestarting getDoor discoverCompany OpenAsk AskRefusal askToOpen endAsk readAsk PendingAsk getAsks answerAsk InviteInfo getInviteInfo joinWithInvite signInWithLink waitForHub",
      "client/org": "SavedView getViews saveView deleteView Person getPeople InviteRow getInvites makeInvite takeBackInvite Member InOrg setRole removeMember AllowedEndpoint getEndpoints setEndpoint Retention getRetention setRetention Tenant getTenants addTenant addTenantRepo TokenRow getTokens",
      "client/audit": "AuditRecord AuditFilter AuditPage auditQs getAuditRecords downloadAudit",
      "client/work": "WorkBucket WorkAttempt WorkLatest WorkPr WorkItem PieceState ClosedBecause ProofLabel WorkProof WorkCounts WorkResults Facet WorkFacets WorkCaps WorkResponse getWorkCaps WorkGoalAssignmentLink getWorkItem RequestedGoal getRequestedGoals WorkQuery getWork WorkSort WorkIndexQuery WorkIndexResponse indexQs getWorkIndex getWorkCsv downloadWorkCsv ackWork unackWork",
      "client/checks": "CheckDiff HoldRef CheckItem RunChecks getRunChecks",
      "client/previews": "Preview getPreviews",
      "client/publish": "publishPath RunPublication getRunPublication reconcileRunPublication publishRun",
      "client/runners": "RunnerState Runner RunnersResponse getRunners forgetRunner",
      "client/decisions": "Decision Dispute DecisionItem DecisionRecord ReadyRecord RunDecisions getDecisions RetryRequest DecisionResult postDecision ReadyResult markReady sendBack",
      "client/steer": "STEER_MAX steerLength SteerFeedItem SteerState getSteer SteerResult postSteer stopAfterStep",
      "client/contract": "ContractOptions ContractLine ContractMerges ContractEstimate ContractView previewContract startContract readStartContract",
      "client/issues": "IssueRow IssueCheckout IssuesResponse getRepoIssues StartIssuesBody IssueRunReference IssueAnswer StartIssuesResult IssueStartReceipt getIssueStartReceipt getQueuedIssueRun START_UNREACHABLE startIssues",
      "client/app_proof": "LineState ProofResult ProofLine AppProofView AppProofAnswer getAppProof shareAppProof unshareAppProof",
      // ShipEnvironment and deploymentId live with the actions: ship reads actions, so actions must not read ship.
      "client/results": "Who ResultLines DeliverySay AppRef Odd HostAsk NeedAction WorkDeploymentReference getResult deploymentDecisionReceipt deploymentReview doAction ShipEnvironment deploymentId",
      "client/needs": "NeedKind Need NeedGroup NEED_GROUPS GROUP_WORDS RiskView NeedsAnswer QuestionState getQuestionState getNeeds SeenAttempt seenRows markSeen undoSeen",
      "client/safety": "WatchCounts RunSafety getRunSafety distrustRun",
      "client/grants": "Grant GrantBody GrantAsk listGrants listGrantAsks giveGrant takeBackGrant",
      "client/knowledge": "FactState KnownSource KnownDependency KnownSources KnownFact FactsAnswer getKnownSources getFacts FolderFile getFolder folderFile getFolderFile correctFolderFile deleteFolderFile syncKnowledge",
      "client/ship": "Standing DeployChecks ShipLine ProgramRow RecordedProbe OutcomeTotals RecordedOutcome ShipProgram AppDoor SchemaWrite ShipRepo PlanView ShipPlanAnswer CustomerReview getCustomerReview getShipPlan NoPlace getShipHistory ProgramStepMove ProgramMove ProgramBody ProgramAnswer moveProgram askMove moveAnswer",
      "client/goals": "actOnGoal PlanLine GoalOutcomeInput GoalOutcomeView GoalWorkspaceMember GoalWorkspaceOffer GoalReceiverOffer GoalAssignmentOffer GoalAssignmentSettlement GoalSettlementRequest GoalSettlementReceipt GoalPlanningClosure GoalAssignmentRecovery GoalCloseReview closeGoalWithoutReplay previewGoalClose OwnGoalItem getOpenGoalItems setItemPriority handOverGoal GoalOutputEvidence GoalRecentDecision GoalCompletedAssignment GoalAssignmentInbox goalAssignmentInboxAvailable isGoalItem matchesGoalLookup getGoalAssignments LearningExample ProductionRepair ProductionLearningRead getProductionLearning actOnProductionLearning startGoalAssignment settleGoalAssignment readGoalSettlement closeGoalPlanning readGoalPlanningClosure GoalAssignmentWork GoalRehearsalStage GoalRehearsalScopePin GoalRehearsalApproval GoalRehearsalReceipt GoalRegressionExample GoalLocalCorrection GoalCorrectionEffect GoalDependencyRequest GoalRehearsalPlan SignedGoalWindow GoalObservationInput recordGoalObservation requestGoalCorrection getGoalRehearsal retainGoalRegressionExample rehearseGoal GoalPlanDecisionReadback GoalPlan GoalPlanWords getGoalPlan sendGoalPlan retainGoalPlan",
      "client/moves": "MoveSlice MoveOf getMoves",
      "client/stops": "StopReach StopView getStops postStop liftStopById",
      "client/montrics": "Whose MeasureId Period Scope Figure Row Week SplitRow ReadAt Late Difference DriftReport LabelRule OutcomeRate DeliveryWindow TeamBaseline MontricsPage RunRef HeldKind RunWhy getRunWhy postRunMark MontricsRows RunTrace mqs getMontrics InstallationDeployments getInstallationDeployments getMontricsSplit getMontricsRows getRunTrace getMontricsCheck runMontricsCheck setPeopleNames downloadMontricsCsv",
      "client/connections": "PartKind PartMark ConnectionRow Connections NoticeRecord NoticeTest partPath getConnections testConnection removeConnection restoreConnection testNotices",
      "client/jobs": "LineRun LineView JobOffer LinesAnswer getLines",
      "client/notices": "NoticeChoice getNoticeChoice putNoticeChoice",
      "client/delivery": "DeliverStateName DeliverUndo DeliverStep DeliveryChangeView DeliveryState DeliveryView JourneyResult JourneyView JourneysState DeliveryOnAsk shipPost getDelivery deliveryOn setRehearsal startRepair deliveryOff deliveryUndo getJourneys journeysPropose journeysConfirm journeysRemove journeysCheck",
    },
  },
  {
    kind: "rights", file: "packages/control-plane/src/server/auth.ts", ext: ".ts",
    homes: {
      "": "LOOPBACK_BINDS isLoopbackHost peerIp peerIsLoopback tokenMatches bindRefusal hostName hostGuard viewerName personKey ROUTE_SCOPES REMOTE_SCOPES SCOPE_RANK toRe compile COMPILED REMOTE requiredScope dec runOfPath viewOf askedView runInOrg HELD_ROUTES HELD_READS anyToken runActorOf scopeRefusal JOB_CALL CHAT_CALL SIGNAL_CALL STATION_CALL roleReview withOfflineRoleReview apiGuard OPEN_LINK_MS beforeRestore RESTORED_BY endSignIns openMac openLink openPage BROWSER_PREFIX BROWSER_RE sha256hex browserLabel mintBrowser browserIdOf browserLive browserEnded signedInPage openRoute cameSecure CODE_LETTERS letters phoneMac LINK_ZERO phoneLink WRONG_EVERY_MS WRONG_WAITING wrongNext wrongWaiting wrongTurn phoneRoute",
    },
  },
];

// The arrays that are split element by element, and the property a feature file keeps its part in.
const ARRAYS: Record<Kind, Record<string, string>> = {
  commands: { REGISTRY: "command" },
  client: {},
  rights: { ROUTE_SCOPES: "routes", REMOTE_SCOPES: "remote", HELD_ROUTES: "held", HELD_READS: "heldReads" },
};
const GATHERERS = new Set(["gatherCommands", "gatherRights", "Rights", "RouteRow", "DECLARED"]);

const COMMAND_GATHER = `
/** The registry is gathered from one file per command. A name or alias declared twice stops the program: nothing wins by being last. */
export function gatherCommands(list: readonly CmdSpec[]): readonly CmdSpec[] {
  const seen = new Set<string>();
  for (const c of list) for (const n of [c.name, ...(c.aliases ?? [])]) {
    if (seen.has(n)) throw new Error("command declared twice: " + n);
    seen.add(n);
  }
  return list;
}
`;

const RIGHTS_GATHER = `// The Hub's route rights, one file per feature. A route no file declares stays closed (server/auth.ts requiredScope).
import type { Scope } from "../../db/tenancy.ts";

export type RouteRow = readonly [method: string, pattern: string, scope: Scope];
export interface Rights { routes?: readonly RouteRow[]; remote?: readonly RouteRow[]; held?: readonly RegExp[]; heldReads?: readonly RegExp[] }

/** One list out of every feature's part. The same route in two files is an error, never last one wins. */
export function gatherRights<K extends keyof Rights>(files: readonly Rights[], part: K): NonNullable<Rights[K]>[number][] {
  const owner = new Map<string, number>(), out: NonNullable<Rights[K]>[number][] = [];
  files.forEach((f, i) => {
    for (const row of (f[part] ?? []) as readonly NonNullable<Rights[K]>[number][]) {
      const key = row instanceof RegExp ? row.source : row[0] + " " + row[1];
      if ((owner.get(key) ?? i) !== i) throw new Error("route right declared by two files: " + key);
      owner.set(key, i);
      out.push(row);
    }
  });
  return out;
}
`;

// ---- Reading a file. ----
const parse = (path: string, text: string): TS.SourceFile => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

/** One file with a type checker over it alone, so that a local name is never taken for a top-level one. */
function checked(path: string, text: string): { sf: TS.SourceFile; checker: TS.TypeChecker } {
  const sf = parse(path, text);
  const host: TS.CompilerHost = {
    getSourceFile: (f) => (f === path ? sf : undefined), getDefaultLibFileName: () => "lib.d.ts", writeFile: () => {},
    getCurrentDirectory: () => ROOT, getCanonicalFileName: (f) => f, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    fileExists: (f) => f === path, readFile: (f) => (f === path ? text : undefined),
  };
  const program = ts.createProgram([path], { noLib: true, noResolve: true, target: ts.ScriptTarget.Latest }, host);
  return { sf, checker: program.getTypeChecker() };
}

const comments = (src: string, ranges: readonly TS.CommentRange[] | undefined): string[] => (ranges ?? []).map((r) => src.slice(r.pos, r.end));

interface Piece { node: TS.Node; lead: string[]; body: string; trail: string[] }
const render = (p: Piece, comma = ""): string => [...p.lead, p.body + comma + (p.trail.length ? ` ${p.trail.join(" ")}` : "")].join("\n");

function statementPiece(sf: TS.SourceFile, node: TS.Statement): Piece {
  const src = sf.text;
  return { node, lead: comments(src, ts.getLeadingCommentRanges(src, node.pos)), body: src.slice(node.getStart(sf), node.end), trail: comments(src, ts.getTrailingCommentRanges(src, node.end)) };
}

function elementPieces(sf: TS.SourceFile, array: TS.ArrayLiteralExpression): Piece[] {
  const src = sf.text;
  let end = array.getStart(sf) + 1;
  const out = array.elements.map((node): Piece => {
    let after = node.end;
    const comma = after + (/^\s*/.exec(src.slice(after))?.[0].length ?? 0);
    if (src[comma] === ",") after = comma + 1;
    end = after;
    return { node, lead: comments(src, ts.getLeadingCommentRanges(src, node.pos)), body: src.slice(node.getStart(sf), node.end), trail: comments(src, ts.getTrailingCommentRanges(src, after)) };
  });
  const dangling = comments(src, ts.getLeadingCommentRanges(src, end));
  if (dangling.length && out.length) out[out.length - 1]!.trail.push(...dangling);
  return out;
}

function namesOf(s: TS.Statement): TS.Identifier[] {
  if (ts.isVariableStatement(s)) return s.declarationList.declarations.map((d) => (ts.isIdentifier(d.name) ? d.name : stop(`cannot move a destructured declaration: ${d.name.getText()}`)));
  if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && s.name) return [s.name];
  return [];
}

const isExported = (s: TS.Statement): boolean => (ts.getCombinedModifierFlags(s as unknown as TS.Declaration) & ts.ModifierFlags.Export) !== 0;
const isTypeOnly = (s: TS.Statement): boolean => ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s);

function arrayOf(s: TS.Statement): TS.ArrayLiteralExpression {
  const init = ts.isVariableStatement(s) && s.declarationList.declarations.length === 1 ? s.declarationList.declarations[0]!.initializer : undefined;
  return init && ts.isArrayLiteralExpression(init) ? init : stop(`expected an array literal: ${s.getText().slice(0, 60)}`);
}

// ---- Which feature an array element belongs to. null: it names several, and stays where it is. ----
const identifier = (prefix: string, name: string): string => `${prefix}_${name.replace(/[^A-Za-z0-9_]/g, "_")}`;

function commandHome(node: TS.Node): { name: string; module: string; binding: string } {
  if (!ts.isCallExpression(node) || node.expression.getText() !== "cmd") return stop(`a REGISTRY entry is not a cmd(...) call: ${node.getText().slice(0, 60)}`);
  const [name, cls] = node.arguments;
  if (!name || !ts.isStringLiteral(name) || !cls || !ts.isStringLiteral(cls)) return stop(`a REGISTRY entry has no literal name and class: ${node.getText().slice(0, 60)}`);
  return cls.text === "REMOVED"
    ? { name: name.text, module: "commands/retired", binding: identifier("r", name.text) }
    : { name: name.text, module: `commands/${name.text}`, binding: "command" };
}

function rightsFeature(node: TS.Node): string | null {
  if (ts.isRegularExpressionLiteral(node)) return /^\/\^\\\/v1\\\/([a-z0-9-]+)(?=\\|\(|\$)/.exec(node.text)?.[1] ?? null;
  let path = "";
  const find = (n: TS.Node): void => {
    if (!path && ts.isStringLiteralLike(n) && n.text.startsWith("/")) path = n.text;
    else n.forEachChild(find);
  };
  find(node);
  return /^\/(?:v1\/)?([a-z0-9-]+)/.exec(path)?.[1] ?? stop(`a route right names no path: ${node.getText().slice(0, 60)}`);
}

// ---- Planning one file: every output text, nothing written yet. ----
function rebase(spec: string, from: string, to: string): string {
  if (!spec.startsWith(".")) return spec;
  const path = relative(dirname(to), resolve(dirname(from), spec));
  return path.startsWith(".") ? path : `./${path}`;
}

interface Imported { from: string; name: string; type: boolean; as?: string }
function importLines(list: Imported[]): string[] {
  const groups = new Map<string, Set<string>>();
  for (const i of list) {
    const key = `${i.type ? "import type" : "import"}\n${i.from}`;
    if (!groups.has(key)) groups.set(key, new Set());
    groups.get(key)!.add(i.as && i.as !== i.name ? `${i.name} as ${i.as}` : i.name);
  }
  return [...groups].map(([key, names]) => {
    const [word, from] = key.split("\n");
    return `${word} { ${[...names].join(", ")} } from "${from}";`;
  });
}

function plan(target: Target, text: string): Map<string, string> {
  const facade = join(ROOT, target.file);
  const { sf, checker } = checked(facade, text);
  const fileOf = (module: string): string => (module === "" ? facade : join(dirname(facade), `${module}.ts`));
  const specifier = (from: string, module: string): string => rebase(`./${module}${target.ext}`, facade, fileOf(from));

  const home = new Map<string, string>();
  for (const [module, names] of Object.entries(target.homes)) for (const n of names.split(" ")) {
    if (home.has(n)) stop(`${n} is listed twice for ${target.file}`);
    home.set(n, module);
  }

  // Every top-level name, and what each import binds.
  const declared = new Map<TS.Symbol, { name: string; module: string; statement: TS.Statement }>();
  const bound = new Map<TS.Symbol, { spec: string; name: string; as: string; type: boolean }>();
  const found = new Set<string>();
  const body: { module: string; piece: Piece; statement: TS.Statement; array?: string }[] = [];
  const kept: Piece[] = [];
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s)) {
      const clause = s.importClause, spec = (s.moduleSpecifier as TS.StringLiteral).text;
      if (!clause || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) stop(`${target.file}: only named imports can be moved: ${s.getText()}`);
      for (const el of (clause!.namedBindings as TS.NamedImports).elements) {
        bound.set(checker.getSymbolAtLocation(el.name)!, { spec, name: (el.propertyName ?? el.name).text, as: el.name.text, type: clause!.isTypeOnly || el.isTypeOnly });
      }
      continue;
    }
    if (ts.isExportDeclaration(s)) {
      kept.push(statementPiece(sf, s));
      continue;
    }
    const names = namesOf(s);
    if (!names.length) stop(`${target.file}: a top-level statement this script cannot place: ${s.getText().slice(0, 80)}`);
    const modules = names.map((n) => home.get(n.text) ?? stop(`${target.file}: new declaration ${n.text} has no home. Add it to HOMES in this script and run again.`));
    if (new Set(modules).size > 1) stop(`${target.file}: ${names.map((n) => n.text).join(", ")} are one statement and must share a home`);
    for (const n of names) {
      found.add(n.text);
      declared.set(checker.getSymbolAtLocation(n)!, { name: n.text, module: modules[0]!, statement: s });
    }
    body.push({ module: modules[0]!, piece: statementPiece(sf, s), statement: s, array: ARRAYS[target.kind][names[0]!.text] ? names[0]!.text : undefined });
  }
  const gone = [...home.keys()].filter((n) => !found.has(n));
  if (gone.length) stop(`${target.file}: declarations listed in HOMES are missing (renamed or removed): ${gone.join(", ")}`);
  for (const a of Object.keys(ARRAYS[target.kind])) if (!found.has(a)) stop(`${target.file}: ${a} is missing`);

  // What each output file holds.
  const chunks = new Map<string, { text: string; nodes: TS.Node[] }[]>([["", []]]);
  const extra = new Map<string, Imported[]>([["", []]]);
  const start = (module: string): void => {
    if (!chunks.has(module)) chunks.set(module, []), extra.set(module, []);
  };
  const put = (module: string, textOf: string, nodes: TS.Node[]): void => {
    start(module);
    chunks.get(module)!.push({ text: textOf, nodes });
  };
  const promoted = new Set<string>(); // private until now, exported because another file reads it

  // A name read from another file has to be exported there.
  const readsFrom = (module: string, node: TS.Node): void => {
    const walk = (n: TS.Node): void => {
      if (ts.isIdentifier(n)) {
        const symbol = ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent)
          : ts.isExportSpecifier(n.parent) && !n.parent.parent.parent.moduleSpecifier ? checker.getExportSpecifierLocalTargetSymbol(n.parent)
          : checker.getSymbolAtLocation(n);
        const local = symbol && declared.get(symbol), outer = symbol && bound.get(symbol);
        if (local && local.module !== module) {
          if (local.module === "" && module !== "") stop(`${target.file}: ${module} reads ${local.name}, which stays in the old file. That would be an import cycle: give ${local.name} another home.`);
          extra.get(module)!.push({ from: specifier(module, local.module), name: local.name, type: isTypeOnly(local.statement) });
          if (!isExported(local.statement)) promoted.add(local.name);
        }
        if (outer) extra.get(module)!.push({ from: rebase(outer.spec, facade, fileOf(module)), name: outer.name, as: outer.as, type: outer.type });
      }
      n.forEachChild(walk);
    };
    walk(node);
  };

  const commandList: string[] = [];
  const parts = new Map<string, Map<string, Piece[]>>(); // rights: feature, property, rows
  const shared = new Map<string, Piece[]>(); // rows that name several features
  const later: Parameters<typeof put>[] = []; // element chunks: they read declarations, so they follow them
  for (const b of body) {
    if (!b.array) continue;
    for (const piece of elementPieces(sf, arrayOf(b.statement))) {
      if (target.kind === "commands") {
        const c = commandHome(piece.node);
        const annotation = `export const ${c.binding}: CmdSpec =\n  ${piece.body};${piece.trail.length ? ` ${piece.trail.join(" ")}` : ""}`;
        start(c.module);
        later.push([c.module, [...piece.lead, annotation].join("\n"), [piece.node]]);
        extra.get(c.module)!.push({ from: specifier(c.module, "spec"), name: "CmdSpec", type: true });
        const alias = identifier("c", c.name);
        extra.get("")!.push({ from: specifier("", c.module), name: c.binding, as: alias, type: false });
        commandList.push(alias);
      } else {
        const feature = rightsFeature(piece.node), property = ARRAYS.rights[b.array]!;
        if (feature === null) {
          shared.set(b.array, [...(shared.get(b.array) ?? []), piece]);
          continue;
        }
        const module = `rights/${feature}`;
        if (!parts.has(module)) parts.set(module, new Map());
        parts.get(module)!.set(property, [...(parts.get(module)!.get(property) ?? []), piece]);
      }
    }
  }
  for (const [module, properties] of parts) {
    const rows = [...properties].map(([property, list]) => `  ${property}: [\n${list.map((p) => render(p, ",")).join("\n")}\n  ],`);
    start(module);
    later.push([module, `export const rights: Rights = {\n${rows.join("\n")}\n};`, [...properties.values()].flatMap((l) => l.map((p) => p.node))]);
    extra.get(module)!.push({ from: specifier(module, "rights/_gather"), name: "Rights", type: true });
    extra.get("")!.push({ from: specifier("", module), name: "rights", as: identifier("r", module.slice("rights/".length)), type: false });
  }

  let declaredEmitted = false;
  for (const b of body) {
    const { piece, statement, module } = b;
    if (!b.array) {
      put(module, render(piece), [statement]);
      continue;
    }
    const head = piece.body.slice(0, arrayOf(statement).getStart(sf) - statement.getStart(sf));
    let value: string;
    if (target.kind === "commands") {
      value = `gatherCommands([\n${commandList.map((c) => `  ${c},`).join("\n")}\n])`;
      extra.get("")!.push({ from: specifier("", "spec"), name: "gatherCommands", type: false });
    } else {
      const gathered = `gatherRights(DECLARED, "${ARRAYS.rights[b.array]}")`;
      const own = shared.get(b.array);
      value = own ? `[\n${own.map((p) => render(p, ",")).join("\n")}\n  ...${gathered},\n]` : gathered;
      extra.get("")!.push({ from: specifier("", "rights/_gather"), name: "gatherRights", type: false }, { from: specifier("", "rights/_gather"), name: "Rights", type: true });
      if (!declaredEmitted) {
        const all = [...parts.keys()].map((m) => `  ${identifier("r", m.slice("rights/".length))},`);
        put("", `/** Every feature's route rights, one file each. */\nconst DECLARED: readonly Rights[] = [\n${all.join("\n")}\n];`, []);
        declaredEmitted = true;
      }
    }
    put("", render({ ...piece, body: `${head}${value};` }), []); // only its type still reads anything
    const annotation = (statement as TS.VariableStatement).declarationList.declarations[0]!.type;
    if (annotation) readsFrom("", annotation);
  }

  for (const c of later) put(...c);

  // Imports, from what the moved text reads.
  for (const [module, list] of chunks) for (const c of list) for (const node of c.nodes) readsFrom(module, node);
  for (const piece of kept) readsFrom("", piece.node);

  const out = new Map<string, string>();
  for (const [module, list] of chunks) {
    if (module === "") continue;
    const texts = list.map((c) => {
      const s = c.nodes[0];
      if (!s || !ts.isStatement(s)) return c.text;
      const names = namesOf(s);
      if (!names.some((n) => promoted.has(n.text))) return c.text;
      const own = s.getText(sf);
      return c.text.replace(own, () => `export ${own}`);
    });
    if (module === "spec") texts.push(COMMAND_GATHER.trim());
    const note = module.startsWith("rights/") ? `// Route rights of /${module.slice(7)}, gathered by ../auth.ts.\n` : "";
    out.set(fileOf(module), `${note}${importLines(extra.get(module)!).join("\n")}\n\n${texts.join("\n")}\n`.replace(/^\n+/, ""));
  }
  if (target.kind === "rights") out.set(fileOf("rights/_gather"), RIGHTS_GATHER);

  // The old file: its header and imports still in use, what it gathers, and the same exports as before.
  const first = sf.statements[0]!;
  const header = comments(text, ts.getLeadingCommentRanges(text, first.pos));
  const exports: string[] = [];
  for (const module of [...out.keys()].map((f) => relative(dirname(facade), f).replace(/\.ts$/, "").replace(/\\/g, "/"))) {
    const moved = [...declared.values()].filter((d) => d.module === module);
    if (!moved.some((d) => isExported(d.statement))) continue;
    const from = specifier("", module);
    if (target.kind === "client" && !moved.some((d) => promoted.has(d.name))) {
      exports.push(`export * from "${from}";`);
    } else {
      const names = [...new Set(moved.filter((d) => isExported(d.statement)).map((d) => `${isTypeOnly(d.statement) ? "type " : ""}${d.name}`))];
      exports.push(`export {\n${names.map((n) => `  ${n},`).join("\n")}\n} from "${from}";`);
    }
  }
  const facadeText = [
    ...header, ...importLines(extra.get("")!), "", ...exports, "",
    ...kept.map((p) => render(p)), ...chunks.get("")!.map((c) => c.text),
  ].join("\n").replace(/\n{3,}/g, "\n\n");
  out.set(facade, `${facadeText.replace(/\n+$/, "")}\n`);
  return out;
}

// ---- Files that read the moved text by path. Each edit must find its text, or nothing is written. ----
interface Edit { file: string; old: string; next: string; every?: boolean }
function readerEdits(planned: Map<string, string>): Edit[] {
  const reg = "loki-ts/src/cli/registry.ts", start = "loki-ts/src/cli/commands/start.ts";
  const greps = [`grep -q 'bool("--split"' "$ROOT/`, `grep -q 'bool("--program"' "$ROOT/`, `grep -q 'str("--repo", "<dir>", "Experimental. With --program' "$ROOT/`];
  // The words are put together here so that this script is not itself one of the files the row below counts.
  const label = new RegExp([["display", "label"].join("_"), "display" + "Label", "DISPLAY" + "_READY", "receiptStatus" + "Of", '[!=]==? "TEST' + 'ED"'].join("|"));
  const api = "packages/control-plane/ui/src/api.ts";
  const readers = [...planned].filter(([f, t]) => relative(ROOT, f).startsWith("packages/control-plane/ui/src/") && label.test(t)).map(([f]) => relative(ROOT, f)).sort();
  return [
    { file: "packages/control-plane/ui/vite.config.ts", old: `new URL("../../../${reg}", import.meta.url)`, next: `new URL("../../../loki-ts/src/cli/", import.meta.url)` },
    { file: "tests/min/hygiene.sh", old: `| grep -v '^loki-ts/src/cli/registry.ts$' |`, next: `| grep -v '^loki-ts/src/cli/registry.ts$' | grep -v '^loki-ts/src/cli/commands/' |` },
    { file: "tests/min/hygiene.sh", old: String.raw`ui\/src\/(api\.ts|lib\/[^/]+\.ts)$`, next: String.raw`ui\/src\/(api\.ts|(lib|client)\/[^/]+\.ts)$` },
    // The lists in api.ts that re-export a feature file are not a use of a name.
    { file: "tests/min/hygiene.sh", old: `const s = await Bun.file(f).text(); for (const w of s.match(word) ?? []) seen.set`, next: String.raw`const s = (await Bun.file(f).text()).replace(/^export \{[^}]*\} from "\.\/client\/[^"]*";/gm, ""); for (const w of s.match(word) ?? []) seen.set` },
    { file: "tests/min/cli-entrypoints.sh", old: `':!${reg}'`, next: `':!${reg}' ':!loki-ts/src/cli/commands'`, every: true },
    { file: "tests/min/fixtures/control-ui.ts", old: `...["lib", "components"].flatMap`, next: `...["lib", "components", "client"].flatMap` },
    ...greps.map((g) => ({ file: "tests/min/decompose-and-intake.sh", old: `${g}${reg}"`, next: `${g}${start}"` })),
    { file: "tests/min/decompose-and-intake.sh", old: `fs.readFileSync(ROOT + "/${reg}", "utf8").includes('bool("--hub"`, next: `fs.readFileSync(ROOT + "/${start}", "utf8").includes('bool("--hub"` },
    { file: "tests/min/one-line-goal.sh", old: `rg = fs.readFileSync("./src/cli/registry.ts", "utf8")`, next: `rg = fs.readFileSync("./src/cli/commands/address.ts", "utf8")` },
    { file: "tests/min/release-notes.sh", old: `reg = open(root + "/${reg}").read()`, next: `reg = "".join(open(f).read() for f in __import__("glob").glob(root + "/loki-ts/src/cli/commands/*.ts"))` },
    { file: "tests/min/engine10-e2e-stub.sh", old: `${api} `, next: readers.map((r) => `${r} `).join("") },
  ];
}

function applyEdits(edits: Edit[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of edits) {
    const path = join(ROOT, e.file), text = out.get(path) ?? readFileSync(path, "utf8");
    const count = text.split(e.old).length - 1;
    if (count < 1 || (!e.every && count > 1)) stop(`${e.file}: expected ${e.every ? "at least one" : "exactly one"} of ${JSON.stringify(e.old)}, found ${count}. Update readerEdits.`);
    out.set(path, text.split(e.old).join(e.next));
  }
  return out;
}

// ---- The proof. ----
const normal = (s: TS.Statement, sf: TS.SourceFile): string => s.getText(sf).replace(/^export\s+/, "");
const count = (list: string[]): Map<string, number> => list.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
function difference(before: string[], after: string[]): string[] {
  const a = count(before), b = count(after);
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).map((k) => `${a.get(k) ?? 0} before, ${b.get(k) ?? 0} after: ${k.slice(0, 100)}`);
}

/** A program over one module, its planned files read from memory. */
function programOf(path: string, files: Map<string, string>): TS.Program {
  const options: TS.CompilerOptions = { noLib: true, types: [], noEmit: true, allowImportingTsExtensions: true, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const host = ts.createCompilerHost(options, true);
  const exists = host.fileExists.bind(host), read = host.readFile.bind(host), get = host.getSourceFile.bind(host);
  host.fileExists = (f) => files.has(f) || exists(f);
  host.readFile = (f) => files.get(f) ?? read(f);
  host.getSourceFile = (f, v, ...rest) => (files.has(f) ? ts.createSourceFile(f, files.get(f)!, v, true) : get(f, v, ...rest));
  host.directoryExists = (d) => [...files.keys()].some((f) => f.startsWith(`${d}/`)) || ts.sys.directoryExists(d);
  return ts.createProgram([path], options, host);
}

/** The names a module exports, and whether each is a value or only a type. */
function exportsOf(path: string, files: Map<string, string>): string[] {
  const program = programOf(path, files), checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(program.getSourceFile(path)!)!;
  return checker.getExportsOfModule(module).map((s) => {
    const real = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
    return `${s.name} ${real.flags & ts.SymbolFlags.Value ? "value" : "type"}`;
  });
}

/** Values an output file reads before declaring them: it would throw on import. */
function earlyReads(path: string, files: Map<string, string>): string[] {
  const program = programOf(path, files);
  return [...files.keys()].flatMap((f) => program.getSemanticDiagnostics(program.getSourceFile(f) ?? stop(`${relative(ROOT, f)} is not reached from the old file`)))
    .filter((d) => d.code === 2448 || d.code === 2449 || d.code === 2450) // used before its declaration: variable, class, enum
    .map((d) => `${relative(ROOT, d.file!.fileName)}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
}

function edgesOf(path: string, text: string, set: Map<string, string>): string[] {
  return parse(path, text).statements.flatMap((s) => {
    if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) return [];
    const spec = (s.moduleSpecifier as TS.StringLiteral).text;
    if (!spec.startsWith(".")) return [];
    const to = resolve(dirname(path), spec.endsWith(".ts") ? spec : `${spec}.ts`);
    return set.has(to) ? [to] : [];
  });
}

/** Cycles among the old file and the new ones. Nothing outside imports a new file, so a cycle that is new has to lie among these. */
function cycles(set: Map<string, string>): string[] {
  const state = new Map<string, number>(), path: string[] = [], out: string[] = [];
  const visit = (f: string): void => {
    state.set(f, 1);
    path.push(f);
    for (const to of edgesOf(f, set.get(f)!, set)) {
      if (state.get(to) === 1) out.push([...path.slice(path.indexOf(to)), to].map((p) => relative(ROOT, p)).join(" -> "));
      else if (!state.get(to)) visit(to);
    }
    path.pop();
    state.set(f, 2);
  };
  for (const f of set.keys()) if (!state.get(f)) visit(f);
  return out;
}

/** The top-level declarations and array elements of a set of files, the gathering code left out. */
function inventory(target: Target, files: Map<string, string>): { declarations: string[]; elements: Map<string, string[]> } {
  const declarations: string[] = [];
  const elements = new Map<string, string[]>();
  const add = (key: string, pieces: Piece[]): void => {
    elements.set(key, [...(elements.get(key) ?? []), ...pieces.map((p) => render(p))]);
  };
  const facade = join(ROOT, target.file);
  const split = files.size > 1;
  const arrays = ARRAYS[target.kind];
  const byProperty = new Map(Object.entries(arrays).map(([a, p]) => [p, a]));
  for (const [path, text] of files) {
    const sf = parse(path, text);
    for (const s of sf.statements) {
      if (ts.isImportDeclaration(s)) continue;
      if (ts.isExportDeclaration(s)) {
        if (!s.moduleSpecifier || !files.has(resolve(dirname(path), `${(s.moduleSpecifier as TS.StringLiteral).text.replace(/\.ts$/, "")}.ts`))) declarations.push(normal(s, sf));
        continue;
      }
      const name = namesOf(s)[0]?.text ?? "";
      if (split && target.kind !== "client" && GATHERERS.has(name)) continue;
      if (arrays[name]) {
        // A monolith holds every element; a gathering file holds only those that name several features.
        const init = (s as TS.VariableStatement).declarationList.declarations[0]!.initializer!;
        if (ts.isArrayLiteralExpression(init) && target.kind === "rights") add(name, elementPieces(sf, init).filter((p) => !ts.isSpreadElement(p.node) || !p.body.startsWith("...gatherRights(")));
        else if (ts.isArrayLiteralExpression(init)) add(name, elementPieces(sf, init));
        continue;
      }
      if (split && path !== facade && target.kind === "rights" && name === "rights") {
        const object = (s as TS.VariableStatement).declarationList.declarations[0]!.initializer as TS.ObjectLiteralExpression;
        for (const p of object.properties) {
          const property = p as TS.PropertyAssignment;
          add(byProperty.get(property.name.getText(sf))!, elementPieces(sf, property.initializer as TS.ArrayLiteralExpression));
        }
        continue;
      }
      if (split && path !== facade && target.kind === "commands" && (name === "command" || name.startsWith("r_"))) continue;
      declarations.push(normal(s, sf));
    }
  }
  // Commands in the order the gathering list names them.
  if (split && target.kind === "commands") {
    const sf = parse(facade, files.get(facade)!);
    const from = new Map<string, { path: string; name: string }>();
    for (const s of sf.statements) {
      if (!ts.isImportDeclaration(s)) continue;
      const path = resolve(dirname(facade), `${(s.moduleSpecifier as TS.StringLiteral).text}.ts`);
      for (const el of (s.importClause!.namedBindings as TS.NamedImports).elements) from.set(el.name.text, { path, name: (el.propertyName ?? el.name).text });
    }
    const registry = sf.statements.find((s) => namesOf(s)[0]?.text === "REGISTRY")!;
    const call = (registry as TS.VariableStatement).declarationList.declarations[0]!.initializer as TS.CallExpression;
    const listed = new Set<string>();
    elements.set("REGISTRY", (call.arguments[0] as TS.ArrayLiteralExpression).elements.map((e) => {
      const origin = from.get(e.getText(sf)) ?? stop(`REGISTRY lists ${e.getText(sf)}, which is not imported`);
      listed.add(`${origin.path} ${origin.name}`);
      const own = parse(origin.path, files.get(origin.path) ?? stop(`missing file ${relative(ROOT, origin.path)}`));
      const s = own.statements.find((x) => namesOf(x)[0]?.text === origin.name) ?? stop(`${origin.name} is missing from ${relative(ROOT, origin.path)}`);
      const piece = statementPiece(own, s);
      const init = (s as TS.VariableStatement).declarationList.declarations[0]!.initializer!;
      return render({ ...piece, body: init.getText(own) });
    }));
    for (const [path, text] of files) if (path.includes("/commands/")) for (const s of parse(path, text).statements) {
      const name = namesOf(s)[0]?.text ?? "";
      if ((name === "command" || name.startsWith("r_")) && !listed.has(`${path} ${name}`)) declarations.push(`unlisted command in ${relative(ROOT, path)}`);
    }
  }
  return { declarations, elements };
}

function check(target: Target, before: string, after: Map<string, string>): boolean {
  const facade = join(ROOT, target.file);
  const was = inventory(target, new Map([[facade, before]])), is = inventory(target, after);
  const problems: string[] = [];
  problems.push(...difference(was.declarations, is.declarations).map((d) => `declaration ${d}`));
  for (const name of Object.keys(ARRAYS[target.kind])) {
    const a = was.elements.get(name) ?? [], b = is.elements.get(name) ?? [];
    problems.push(...difference(a, b).map((d) => `${name} element ${d}`));
    // Commands keep one order. Route rights are grouped by feature and keep their order inside each group.
    if (target.kind === "commands" && a.join("\0") !== b.join("\0")) problems.push(`${name} is in a different order`);
    if (target.kind === "rights") {
      const inGroup = (list: string[], feature: string): string => list.filter((x) => new RegExp(`"/(?:v1/)?${feature}(?=[/."])`).test(x)).join("\0");
      for (const path of after.keys()) {
        const feature = /\/rights\/([a-z0-9-]+)\.ts$/.exec(path)?.[1];
        if (feature && inGroup(a, feature) !== inGroup(b, feature)) problems.push(`${name}: the order under /v1/${feature} changed`);
      }
    }
  }
  const then = exportsOf(facade, new Map([[facade, before]])), now = exportsOf(facade, after);
  problems.push(...difference(then, now).map((d) => `export ${d}`));
  problems.push(...earlyReads(facade, after).map((e) => `read before declaration: ${e}`));
  problems.push(...cycles(after).map((c) => `import cycle: ${c}`));
  const total = [...was.elements.values()].reduce((n, l) => n + l.length, 0);
  console.log(`${target.file}: ${after.size - 1} files beside it, ${was.declarations.length} declarations, ${total} array elements, ${then.length} exports: ${problems.length ? "DIFFERENT" : "equal, no import cycle"}`);
  for (const p of problems) console.log(`  ${p}`);
  return problems.length === 0;
}

// ---- Main. ----
const args = process.argv.slice(2);
const checking = args.includes("--check");
const base = args.includes("--base") ? (args[args.indexOf("--base") + 1] ?? stop("--base needs a revision")) : "HEAD";
const NEW_DIR: Record<Kind, string> = { commands: "commands", client: "client", rights: "rights" };

const isSplit = (t: Target): boolean => existsSync(join(ROOT, dirname(t.file), NEW_DIR[t.kind]));

function onDisk(t: Target): Map<string, string> {
  const facade = join(ROOT, t.file), dir = join(dirname(facade), NEW_DIR[t.kind]);
  const paths = [facade, ...readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => join(dir, f))];
  if (t.kind === "commands") paths.push(join(dirname(facade), "spec.ts"));
  return new Map(paths.map((p) => [p, readFileSync(p, "utf8")]));
}

if (checking) {
  let ok = true;
  for (const t of TARGETS) {
    const split = isSplit(t);
    const before = split ? execFileSync("git", ["show", `${base}:${t.file}`], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 }) : readFileSync(join(ROOT, t.file), "utf8");
    ok = check(t, before, split ? onDisk(t) : plan(t, before)) && ok;
  }
  process.exit(ok ? 0 : 1);
} else {
  const done = TARGETS.filter(isSplit);
  if (done.length) stop(`already split: ${done.map((t) => t.file).join(", ")}`);
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26 });
  if (dirty) stop(`the working tree has uncommitted changes, so nothing was written. Commit or stash them first:\n${dirty.trimEnd()}`);
  const planned = new Map<string, string>();
  let ok = true;
  for (const t of TARGETS) {
    const before = readFileSync(join(ROOT, t.file), "utf8");
    const after = plan(t, before);
    ok = check(t, before, after) && ok;
    for (const [path, text] of after) {
      if (path !== join(ROOT, t.file) && existsSync(path)) stop(`${relative(ROOT, path)} already exists and would be overwritten`);
      planned.set(path, text);
    }
  }
  if (!ok) stop("the plan changes something, so nothing was written");
  const edits = applyEdits(readerEdits(planned));
  for (const [path, text] of [...planned, ...edits]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  console.log(`written: ${planned.size} source files, ${edits.size} files that read them by path`);
}
