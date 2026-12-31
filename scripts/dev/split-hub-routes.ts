// Splits the Hub queue routes, the needs routes and the work page into modules along their seams, moving whole top-level declarations by name.
// New file: no script owns a mechanical move of source declarations.
//   bun scripts/dev/split-hub-routes.ts                    plan, check in memory, then write (nothing is written if a check fails)
//   bun scripts/dev/split-hub-routes.ts --check            prove the move against --against <rev> (default HEAD), or prove the plan if not yet split
// Flags: --root <repo>  --against <rev>  --quiet
// It uses the compiler API of the typescript that loki-ts has installed (cd loki-ts && bun install). It runs no code of the project.
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type * as TS from "typescript";

const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => { const i = argv.indexOf(name); return i < 0 ? undefined : argv[i + 1]; };
const ROOT = resolve(flag("--root") ?? join(import.meta.dir, "..", ".."));
const CHECK = argv.includes("--check"), AGAINST = flag("--against") ?? "HEAD", QUIET = argv.includes("--quiet");
const ts = createRequire(join(ROOT, "loki-ts", "package.json"))("typescript") as typeof TS;
const stop = (message: string): never => { process.stderr.write(`split: ${message}\n`); process.exit(1); };

// ---- the homes ----
interface Family { facade: string; modules: Record<string, { seam: string; names: string }>; keep: string }
const R = "packages/control-plane/src/server/routes", C = "packages/control-plane/ui/src/components";

const FAMILIES: Family[] = [
  { facade: `${R}/queue.ts`, keep: "mountStartsHere mount", modules: {
    queue_inputs: { seam: "what may be asked for: kinds, ref shapes, repository names, brief text, hashing and parsing", names: `
      queueOn KINDS DEFAULT_LEASE_KINDS TASK_REF_RE ANSWER_REF_RE RUN_REF_RE PROOF_REF_RE resumeProblem PART_REF_RE partOriginOk REPO_RE KEY_RE SECRETISH secretKey
      normRepo canonicalStartRef BRIEF_REF_RE briefRef briefTextOk startRefOk sha sameHash clip parseJson HUB_ISSUE` },
    queue_item: { seam: "the item row, its public shape, limits, results, the audit row and the column probes", names: `
      STATES OPEN TERMINAL QueueLimits int queueLimits Row visibleRequest itemOut QueueItemOut record QueueResult bad isOperation endingCols hasEndings epochCols hasLeaseEpoch
      HOLD_CAUSES NOT_NOW_TOTAL_MS LOSSES_TO_HOLD DEFERRED_UNTIL NOT_STOPPED stageOf askingOrg heldRepos` },
    queue_settings: { seam: "budgets: the halt, the open-item caps and the settings rows", names: `
      SETTINGS_KIND SETTINGS_LOST QueueSettings queueSettings settingsRow settingsOf setQueueSettings capRefusal scopedRefusal` },
    queue_receipts: { seam: "one click, one item: start and operation receipts and retry keys", names: `
      hubRetryKey hubRetryReserved reserveDirectHubRetry HubRetryIdentity START_REQUEST_UUID startReceiptKeyFor StartReceipt StartReceiptScope issueBatchScope startReceiptId
      acceptedStartFor hasStartReceipts reserveStartReceipt keepStartReceipt keepIssueStartIntent readOperationReceipt readStartReceipt LocalGoal GoalAssignment` },
    queue_grants: { seam: "who may receive and write: saved receivers, writers, dependency policy", names: `
      singleMemberGrant offboarded WriterGrant writerKey writerIntake ReceiverGrant receiverKey receiverIntake receiverPolicy configuredObserver rosterObserver observerSummary
      localObserverOption dependencyAuthority localDependencyOption writerBudget writerHome workspaceAccess workspaceGrant localWriterOption receiverGrant localReceiverOption
      savedReceiver savedWriters savedRoster reservedWriters sameWriterCheckouts matchesWriterPins` },
    queue_admission: { seam: "the offline paired rehearsal: what admits a goal, and the claim rows", names: `
      OFFLINE_GOAL_CLAIM OFFLINE_CLAIM_STAGE LOCAL_CLAIM_STAGE offlineGoalClaims offlineReceiverCurrent OfflineGoalIntake OfflinePairedAdmission pairedReservation
      pairedUnavailable pairedIntakeCurrent offlineGoalAdmissionCurrent` },
    queue_feedback: { seam: "the prior-test proof the signals route binds", names: "feedbackReaders bindFeedbackReader feedbackProof localFeedbackProof" },
    queue_footprint: { seam: "which files an item touches, and proof items", names: "footprintRow keepFootprint sameFiles proofItem" },
    queue_workers: { seam: "runners: identity, regions, polls and why an item waits", names: `
      regionalScope workerBinding WorkerIdentity identitySlug workerIdentity workerIdentityHold WorkerPoll POLL_BUCKET pollStore pollText storePoll regionalWorkers
      regionalCapacity workerWait runnersHeard` },
    queue_intake_pin: { seam: "a local goal's intake pin and whether its dependency is ready", names: "LocalGoalJob LocalGoalSpec LocalGoalIntake localIntakePin dependencyReady" },
    queue_checkouts: { seam: "goal checkouts: pins, lease receipts and operation ids", names: `
      receiptKey goalOperationId goalReceiptKey GoalCheckoutPin intakeCheckoutPin admittedCheckout goalCheckoutKey goalLeaseReceipt localWorkerName checkoutPin goalCheckoutPin
      servingCheckout localGoalCheckoutReady` },
    queue_reviews: { seam: "a person must look: held goals and provider operations", names: `
      retainedGoal outputBeforeExpiry NO_RECEIVER_OUTPUT reviewGoal staleEpoch reviewOperation LOST_AFTER_SEND sentOutside WITHDRAWN BEFORE_RECORDS askWithdrawn standStill` },
    queue_providers: { seam: "provider receipts and payment settlement", names: `
      providerReviews Payment validPayment settlementConfigured settlementSource ProviderReceipt Settlement signedSettlement privateReceiptDirectory localReceipt
      reconcileOperation paymentReconciler` },
    queue_enqueue: { seam: "asking for work", names: "EnqueueIn enqueue" },
    queue_sweep: { seam: "expired leases", names: "sweepExpired" },
    queue_fences: { seam: "the lease fence: who holds an item and what the caller may see", names: "visibleToCaller currentLeaseScope held isResult" },
    queue_lease: { seam: "leasing (with the state only leasing and its proof check share)", names: "LeaseIn untouchedLocalGoal pairedLease withOfflinePairedLease lease workerPolls runnerTakesProof" },
    queue_assignment: { seam: "goal assignment: which worker a goal's item belongs to", names: `
      goalAssignmentIdentity goalAssignmentOfLease authorizedGoalWorker liveGoalAssignment retainedAgreement matchesLocalGoal retainedOwnerGoal acceptedLeasedGoal
      acceptedGoalStart assignedGoalOutcome localItemPin localClaimProof localGoalClaimCurrent localAssignmentFor localGoalOfferMatches DecisionCheckouts localCheckoutMatches` },
    queue_progress: { seam: "goal progress and worker output", names: `
      goalAssignmentProgress workerGoalProgress goalPlanCandidate pairedGoalPins readGoalProgress goalOutputFor reopenWorkerOutput dispatchedGoal unsettledGoal pairedMachineOwner
      PairedAudit pairedExpiry settlementIdentity CLOSED_PLAN planningFence` },
    queue_decisions: { seam: "what a goal owner decides: planning close, execution review, recovery", names: `
      planningCloseCandidate closeGoalPlanning executionReview settlementCandidate missingGoalEvidence DecisionKind retainedWorkerCompletion retainedOwnerDecision recentOwnerDecisions
      terminalReceiverResult terminalWriterResult goalRecoveryInbox` },
    queue_goal_views: { seam: "read and continue a local goal: status, dependency and receiver asks", names: `
      dependencyReport requestedDependency reviewedDependency requestedReceiver localGoalStatus inspectGoalFinish continueLocalGoal` },
    queue_claims: { seam: "binding a worker to a local goal", names: "bindLocalGoalClaim bindCurrentWorker offerLocalItem hasClaimHeartbeat retainOfflineGoalClaim" },
    queue_heartbeat: { seam: "heartbeat (with the paired intent it seals)", names: `
      checkpointSeen PairedReadEvidence pairedIntent pairedIntentKey verifiedPairedIntent withOfflinePairedIntent heartbeat` },
    queue_results: { seam: "results: complete and fail", names: "PairedFinish pairedFinish needsGoalFinish withOfflinePairedFinish finish" },
    queue_retries: { seam: "retries and holds: hand back, hold, unhold", names: "release hold unhold" },
    queue_paired: { seam: "the paired read, a lost paired worker and settlement", names: `
      PairedDecision PairedLossPin pairedRead withOfflinePairedRead offlinePairedRead pairedOwnerItem retainedPairedIntent retainedPairedRead
      retirePairedWorker pairedLossReview settleGoal` },
    queue_owner: { seam: "priorities and what a person does to an item: hand over, cancel, close", names: `
      mayRank programOfStart goalPriority setPriority handOver cancel stopOf UNFENCED ClosedRecord heldRepositories mayClose closeReview closeWithoutReplay QueueEnd queueEnds` },
    queue_list: { seam: "lists, counts and the view of one item", names: "ListQuery QueueScope restrictQueue listItems regionalDemand queueStats itemView" },
    queue_guard: { seam: "the request guard of the queue routes", names: "MAX_BODY GuardC queueGuard" },
    queue_hub: { seam: "a click on the Hub becomes an item", names: `
      pairedAdmission withOfflinePairedAdmission hubWorkQueue hubQueues TRIES_WAITS PARTS_WAITS enqueueHubStart enqueueHubBrief hubQueuedAnswer queuedWithReceipt hubStart hubStartIssues` },
    queue_runs: { seam: "what is asked of a run that the queue holds: cancel, answers, notes", names: `
      itemOfRun changeOf hubCancelRun openAnswers answerOnItsWay runnerHasAnswer withdrawAnswerItems heldBy MAX_NOTES notesDone noteToRun beatWithNotes hubAnswerItem` },
  } },
  { facade: `${R}/needs.ts`, keep: "needsFor mount", modules: {
    needs_types: { seam: "the shapes GET /v1/needs answers with", names: "NeedKind NeedItem Need HostAsk Wrote NEED_GROUPS NeedGroup GROUP_WORDS NeedJob NeedAction NeedsAnswer" },
    needs_words: { seam: "text helpers and the organisation a request reads", names: "Rec text typed sentence ownerOrgOf orgNow" },
    needs_goal: { seam: "what one goal waits for", names: "SIGN_IN signInSteps needsOfGoal" },
    needs_actions: { seam: "what can be done about a card, and by whom", names: "SeenWork seenAction hostAsk THIS_MACHINE runPath askInstead actionsOf needsOfWatch mayDistrust noQueue" },
    needs_delivery: { seam: "deploys, delivery, merging alone and notes (with what is read for them)", names: `
      needsOfDeploys heldDeployNeeds needsOfDelivery mayAllowAlone needsOfAlone alones aloneNeeds ALONE_MS aloneRead aloneKinds NO_NOTE_CONFIRM needsOfNotes waitingNotes noteNeeds
      armedByPerson deliveries readDeliveries deliveryNeeds deliveryRepos mergeOne` },
    needs_queue: { seam: "the one queue: order, groups, short words and the cards that join it", names: `
      jobRepos wideRepos PAGE OLD_MS TIER_RANK TIER_WORDS shortText inTime groupOfPiece groupOfNeed shortOfRow shortOfNeed NeedSlot stoppedTitle NeedsQueue NeedsFilter sameRepo
      queueReviews proposalNeeds incidentNeeds needsQueue byItself afterRestart holeCards markable` },
    needs_page: { seam: "the cards of one page: each piece of work, holds and alike yeses", names: "needOfPiece KIND_WORDS alikeOf changeOfWork heldOf gated" },
    needs_written: { seam: "comments and checks on the pull request of a card", names: "OLD_OWN wroteOf checksOf WROTE_MS wrotes withWritten" },
  } },
  { facade: `${C}/WorkDetail.tsx`, keep: `WorkDetailProps WorkDetail RunDetailRead isRefusal useKeptCopy PIECE_KEPT PIECES_KEPT trimKept WorkPageProps WorkPage WorkPageRead matchesWorkRoute
      JUST_STARTED_MS RunPage StopRun GROUP_PAGE Group actionKey actionForRun ActionBtn Buttons`, modules: {
    WorkDetailShapes: { seam: "shapes the page and its cards share", names: "Result WorkView" },
    WorkDetailFrame: { seam: "the frame of a detail page: sections, folds, waiting", names: "Waiting Elapsed DetailPage Section Say Folded Raw bareText" },
    WorkDetailProof: { seam: "what was asked and what is proven", names: `
      PROMISE_NOT_PROVED PROMISE_CHECK_WORD LINE_WORD lineWord fileOfRaw proofOf stateOf PState PRow P_WORD P_RANK PromiseRows onlyAdds logOf` },
    WorkDetailDelivery: { seam: "delivery, take back and undo", names: "UNDO_SAYS sameSteps stepLook TakenBack TakenBackNote DeliveryStepsView Delivery useDelivery takenBackOf DeliverySteps UndoThis" },
    WorkDetailRecord: { seam: "the record of a run: who ran it, cost, attempts, receipt", names: "ranOn num deploymentHistoryOf workLabelWord ReceiptSection Priced RecordIds Cost AttemptRow Attempts Seen" },
  } },
];

// State that several functions share: the variable and every declaration that reads it must have one home. A reader named here only reads the store.
const SHARED_STATE: Record<string, string[]> = { pairedRead: ["mount"] };

// ---- reading a file ----
interface Decl { names: string[]; node: TS.Statement; start: number; end: number; text: string; exported: boolean; typeOnly: boolean }
interface Imp { local: string; imported: string; from: string; typeOnly: boolean; kind: "named" | "default" | "namespace" }
interface Ref { name: string; type: boolean }
interface Parsed { path: string; src: string; sf: TS.SourceFile; checker: TS.TypeChecker; decls: Decl[]; imports: Imp[]; bare: string[]; reexports: { name: string; local: string; from: string; typeOnly: boolean }[]; header: string }

const nameOf = (st: TS.Statement): string[] | null => {
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.every((d) => ts.isIdentifier(d.name)) ? st.declarationList.declarations.map((d) => (d.name as TS.Identifier).text) : null;
  if (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) return st.name ? [st.name.text] : null;
  return null;
};

function parse(path: string, src: string): Parsed {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true, kind);
  const host: TS.CompilerHost = { getSourceFile: (f) => (f === path ? sf : undefined), getDefaultLibFileName: () => "lib.d.ts", writeFile: () => {}, getCurrentDirectory: () => "/",
    getCanonicalFileName: (f) => f, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n", fileExists: (f) => f === path, readFile: (f) => (f === path ? src : undefined) };
  const program = ts.createProgram([path], { noLib: true, noResolve: true, jsx: ts.JsxEmit.Preserve, allowJs: false, target: ts.ScriptTarget.Latest }, host);
  const errors = program.getSyntacticDiagnostics(sf);
  if (errors.length) stop(`${path} does not parse: ${ts.flattenDiagnosticMessageText(errors[0]!.messageText, "\n")}`);
  const decls: Decl[] = [], imports: Imp[] = [], bare: string[] = [], reexports: Parsed["reexports"] = [];
  // a chunk runs from the end of the statement before it (with that line's trailing comment) to its own end, so every comment moves with one statement
  const tail = (pos: number): number => (ts.getTrailingCommentRanges(src, pos) ?? []).at(-1)?.end ?? pos;
  let cursor = 0, header = "";
  for (const st of sf.statements) {
    const end = tail(st.end);
    if (ts.isImportDeclaration(st)) {
      if (!header) header = src.slice(0, st.getStart()).trimEnd();
      const from = (st.moduleSpecifier as TS.StringLiteral).text, clause = st.importClause;
      if (!clause) bare.push(from);
      else {
        if (clause.name) imports.push({ local: clause.name.text, imported: "default", from, typeOnly: clause.isTypeOnly, kind: "default" });
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) imports.push({ local: nb.name.text, imported: "*", from, typeOnly: clause.isTypeOnly, kind: "namespace" });
        else if (nb) for (const e of nb.elements) imports.push({ local: e.name.text, imported: (e.propertyName ?? e.name).text, from, typeOnly: clause.isTypeOnly || e.isTypeOnly, kind: "named" });
      }
    } else if (ts.isExportDeclaration(st)) {
      if (!st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) stop(`${path} has an export form this script does not move: ${st.getText().slice(0, 80)}`);
      else for (const e of st.exportClause.elements) reexports.push({ name: e.name.text, local: (e.propertyName ?? e.name).text, from: (st.moduleSpecifier as TS.StringLiteral).text, typeOnly: st.isTypeOnly || e.isTypeOnly });
    } else {
      const names = nameOf(st);
      if (!names) stop(`${path}:${sf.getLineAndCharacterOfPosition(st.getStart()).line + 1} has a top-level statement that is not a named declaration, so it has no home: ${st.getText().slice(0, 80)}`);
      const mods = ts.canHaveModifiers(st) ? ts.getModifiers(st) ?? [] : [];
      if (mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) stop(`${path}: a default export is not handled (${names!.join(", ")})`);
      const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      const at = st.getStart();
      let body = src.slice(cursor, end);
      if (exported) body = src.slice(cursor, at) + src.slice(at, end).replace(/^export\s+/, "");
      decls.push({ names: names!, node: st, start: cursor, end, text: body.trim(), exported, typeOnly: ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) });
    }
    cursor = end;
  }
  if (src.slice(cursor).trim()) decls.length && (decls.at(-1)!.text += "\n" + src.slice(cursor).trim());
  return { path, src, sf, checker: program.getTypeChecker(), decls, imports, bare, reexports, header };
}

const inTypePosition = (id: TS.Identifier): boolean => {
  let n: TS.Node = id;
  while (ts.isQualifiedName(n.parent) || (ts.isPropertyAccessExpression(n.parent) && ts.isExpressionWithTypeArguments(n.parent.parent))) n = n.parent;
  const p = n.parent;
  if (ts.isTypeReferenceNode(p) || ts.isTypeQueryNode(p)) return true;
  return ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent) && (p.parent.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(p.parent.parent));
};

/** Every use, inside one top-level statement, of a name this file declares at the top or imports. A local of the same name is not a use. */
function refsOf(p: Parsed, node: TS.Node): Ref[] {
  const top = new Set<TS.Node>(p.sf.statements as unknown as TS.Node[]);
  const out: Ref[] = [];
  const walk = (x: TS.Node): void => {
    if (ts.isIdentifier(x)) {
      const parent = x.parent;
      const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === x ? p.checker.getShorthandAssignmentValueSymbol(parent)
        : ts.isExportSpecifier(parent) ? p.checker.getExportSpecifierLocalTargetSymbol(parent) : p.checker.getSymbolAtLocation(x);
      const isTop = symbol?.declarations?.some((d) => {
        if (ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d)) return d.name !== x;
        const statement = ts.isVariableDeclaration(d) ? d.parent.parent : d;
        return top.has(statement) && (d as TS.NamedDeclaration).name !== x;
      });
      if (isTop) out.push({ name: x.text, type: inTypePosition(x) });
    }
    ts.forEachChild(x, walk);
  };
  walk(node);
  return out;
}

// ---- planning a family ----
interface Plan { family: Family; before: Parsed; files: Map<string, string>; moved: { module: string; seam: string; names: string[]; lines: number }[] }
const specOf = (module: string, facade: string): string => `./${module}${facade.endsWith(".tsx") ? "" : ".ts"}`;
const pathOf = (module: string, facade: string): string => join(dirname(facade), module + (facade.endsWith(".tsx") ? ".tsx" : ".ts"));

function plan(family: Family, src: string): Plan {
  const facade = family.facade, before = parse(join(ROOT, facade), src);
  if (before.reexports.length) stop(`${facade} already re-exports: ${before.reexports.map((r) => r.name).join(", ")}. Add them a home or move them first.`);
  const homes = new Map<string, string>(), twice: string[] = [];
  const give = (name: string, module: string): void => { if (homes.has(name)) twice.push(name); homes.set(name, module); };
  for (const n of family.keep.trim().split(/\s+/)) give(n, "");
  for (const [module, m] of Object.entries(family.modules)) for (const n of m.names.trim().split(/\s+/)) give(n, module);
  if (twice.length) stop(`${facade}: listed twice in the homes: ${twice.join(", ")}`);
  const have = new Set(before.decls.flatMap((d) => d.names));
  const missing = [...homes.keys()].filter((n) => !have.has(n)), homeless = [...have].filter((n) => !homes.has(n));
  if (missing.length || homeless.length)
    stop([`${facade} and the homes in this script do not match; nothing was written.`,
      missing.length ? `  missing (listed here, not in the file; renamed or removed?): ${missing.join(", ")}` : "",
      homeless.length ? `  no home (new in the file; add each to a module in FAMILIES): ${homeless.join(", ")}` : ""].filter(Boolean).join("\n"));
  const home = (d: Decl): string => {
    const found = [...new Set(d.names.map((n) => homes.get(n)!))];
    if (found.length > 1) stop(`${facade}: ${d.names.join(", ")} are one statement and need one home`);
    return found[0]!;
  };
  const declOf = new Map<string, Decl>();
  for (const d of before.decls) for (const n of d.names) declOf.set(n, d);
  const refs = new Map<Decl, Ref[]>(before.decls.map((d) => [d, refsOf(before, d.node)]));
  // shared state stays with every function that touches it
  for (const d of before.decls) {
    if (!ts.isVariableStatement(d.node) || !/=\s*new (WeakMap|Map|Set|AsyncLocalStorage)\b/.test(d.node.getText())) continue;
    for (const name of d.names) for (const other of before.decls) {
      if (other === d || !refs.get(other)!.some((r) => r.name === name)) continue;
      if (home(other) !== home(d) && !other.names.some((n) => SHARED_STATE[name]?.includes(n))) stop(`${facade}: ${other.names.join(", ")} uses the state ${name}; both need one home`);
    }
  }
  const needed = new Map<Decl, boolean>(); // used from another module
  for (const d of before.decls) for (const r of refs.get(d)!) {
    const target = declOf.get(r.name);
    if (target && home(target) !== home(d)) {
      if (home(target) === "") stop(`${facade}: ${d.names.join(", ")} uses ${r.name}, which stays in the old file; a module may not import the old file`);
      needed.set(target, true);
    }
  }
  const files = new Map<string, string>(), moved: Plan["moved"] = [];
  const emit = (module: string): string => {
    const mine = before.decls.filter((d) => home(d) === module);
    const uses = new Map<string, boolean>(); // name -> only as a type
    for (const d of mine) for (const r of refs.get(d)!) if (!mine.includes(declOf.get(r.name)!)) uses.set(r.name, (uses.get(r.name) ?? true) && r.type);
    const groups = new Map<string, { named: string[]; def?: string; ns?: string; allType: boolean }>();
    const group = (from: string) => groups.get(from) ?? groups.set(from, { named: [], allType: true }).get(from)!;
    const lines: string[] = [];
    for (const imp of before.imports) { // in the order of the original imports
      if (!uses.has(imp.local)) continue;
      const typeOnly = imp.typeOnly || uses.get(imp.local)!;
      if (imp.kind === "namespace") lines.push(`import ${typeOnly ? "type " : ""}* as ${imp.local} from "${imp.from}";`);
      else {
        const g = group(imp.from);
        g.allType &&= typeOnly;
        if (imp.kind === "default") g.def = `${typeOnly ? "type " : ""}${imp.local}`;
        else g.named.push(`${typeOnly ? "type " : ""}${imp.imported === imp.local ? imp.local : `${imp.imported} as ${imp.local}`}`);
      }
    }
    for (const other of Object.keys(family.modules)) {
      if (other === module) continue;
      for (const d of before.decls) if (home(d) === other) for (const n of d.names) if (uses.has(n)) {
        const g = group(specOf(other, facade)), typeOnly = d.typeOnly || uses.get(n)!;
        g.allType &&= typeOnly;
        g.named.push(`${typeOnly ? "type " : ""}${n}`);
      }
    }
    for (const [from, g] of groups) {
      const named = g.allType ? g.named.map((n) => n.replace(/^type /, "")) : g.named;
      const def = g.def && (g.allType ? g.def.replace(/^type /, "") : g.def);
      const parts = [def, named.length ? `{ ${named.join(", ")} }` : ""].filter(Boolean).join(", ");
      // "import type X, { Y }" is not TypeScript: a type default beside named types is written apart
      if (g.allType && def && named.length) lines.push(`import type ${def} from "${from}";`, `import type { ${named.join(", ")} } from "${from}";`);
      else lines.push(`import ${g.allType ? "type " : ""}${parts} from "${from}";`);
    }
    const body = mine.map((d) => {
      if (!(d.exported || needed.has(d))) return d.text;
      const offset = leadingLength(d.text, before.path);
      return `${d.text.slice(0, offset)}export ${d.text.slice(offset)}`;
    }).join("\n\n");
    let top: string;
    if (module) top = `// Split from ${facade.split("/").at(-1)}: ${family.modules[module]!.seam}.`;
    else {
      top = before.header;
      for (const from of before.bare) lines.unshift(`import "${from}";`);
      for (const other of Object.keys(family.modules)) {
        const out = before.decls.filter((d) => d.exported && home(d) === other).flatMap((d) => d.names.map((n) => (d.typeOnly ? `type ${n}` : n)));
        if (out.length) lines.push(`export { ${out.join(", ")} } from "${specOf(other, facade)}";`);
      }
    }
    const text = [top, lines.join("\n"), body].filter(Boolean).join("\n\n") + "\n";
    if (module) moved.push({ module: pathOf(module, facade), seam: family.modules[module]!.seam, names: mine.flatMap((d) => d.names), lines: text.split("\n").length - 1 });
    else moved.push({ module: facade, seam: "the old path: what stays, and the re-exports", names: mine.flatMap((d) => d.names), lines: text.split("\n").length - 1 });
    return text;
  };
  for (const module of ["", ...Object.keys(family.modules)]) {
    const path = module ? pathOf(module, facade) : facade;
    if (module && existsSync(join(ROOT, path))) stop(`${path} is already there; this split will not write over it`);
    files.set(path, emit(module));
  }
  return { family, before, files, moved };
}

/** How much of a chunk is comments and blank lines, so `export ` goes right before the declaration. */
function leadingLength(chunk: string, path: string): number {
  const sf = ts.createSourceFile(path, chunk, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return sf.statements[0]!.getStart(sf);
}

// ---- proving it ----
type Read = (path: string) => string | undefined;
const diskRead: Read = (p) => (existsSync(join(ROOT, p)) ? readFileSync(join(ROOT, p), "utf8") : undefined);
const GRAPH_ROOTS = ["packages/control-plane/src", "packages/control-plane/ui/src", "loki-ts/src"];
const walkDir = (dir: string): string[] => (existsSync(join(ROOT, dir)) ? readdirSync(join(ROOT, dir), { withFileTypes: true }) : []).flatMap((e) =>
  e.name === "node_modules" ? [] : e.isDirectory() ? walkDir(`${dir}/${e.name}`) : /\.(ts|tsx)$/.test(e.name) && !e.name.endsWith(".d.ts") ? [`${dir}/${e.name}`] : []);

/** Where a declaration's names come from, so a wrong or missing import shows. */
function origins(p: Parsed, d: Decl, homeOfImport: (imp: Imp) => string | null, own: Set<string>): string {
  const byLocal = new Map(p.imports.map((i) => [i.local, i]));
  return [...new Set(refsOf(p, d.node).map((r) => {
    const imp = byLocal.get(r.name);
    if (!imp) return own.has(r.name) ? `family:${r.name}` : `?:${r.name}`;
    return homeOfImport(imp) ?? `${r.name}=${imp.imported}@${imp.from}`;
  }))].sort().join(" ");
}

interface Node { parsed: Parsed; values: Map<string, string> /* local value import -> file that defines it */; edges: Set<string> }
function graph(read: Read, extra: string[]): Map<string, Node> {
  const paths = [...new Set([...GRAPH_ROOTS.flatMap(walkDir), ...extra])].filter((p) => read(p) !== undefined);
  const known = new Set(paths);
  const resolveSpec = (from: string, spec: string): string | null => {
    if (!spec.startsWith(".")) return null;
    const base = relative(ROOT, resolve(ROOT, dirname(from), spec));
    return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find((c) => known.has(c)) ?? null;
  };
  // the graph only needs imports and top-level statements, so a plain parse does
  const out = new Map<string, Node>(), reexports = new Map<string, Map<string, { from: string; name: string }>>();
  const sources = new Map(paths.map((p) => [p, ts.createSourceFile(p, read(p)!, ts.ScriptTarget.Latest, true, p.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)]));
  for (const [path, sf] of sources) for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || !st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue;
    const from = resolveSpec(path, (st.moduleSpecifier as TS.StringLiteral).text);
    if (from) for (const e of st.exportClause.elements) (reexports.get(path) ?? reexports.set(path, new Map()).get(path)!).set(e.name.text, { from, name: (e.propertyName ?? e.name).text });
  }
  const definer = (file: string, name: string): string => { const next = reexports.get(file)?.get(name); return next ? definer(next.from, next.name) : file; };
  for (const [path, sf] of sources) {
    const values = new Map<string, string>(), edges = new Set<string>(), typeUse = new Map<string, boolean>();
    const scan = (x: TS.Node): void => {
      if (ts.isImportDeclaration(x)) return;
      if (ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x)) typeUse.set(x.text, (typeUse.get(x.text) ?? true) && inTypePosition(x));
      ts.forEachChild(x, scan);
    };
    scan(sf);
    for (const st of sf.statements) {
      if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier) {
        const to = resolveSpec(path, (st.moduleSpecifier as TS.StringLiteral).text);
        if (!to) continue;
        if (ts.isExportDeclaration(st)) {
          if (!st.isTypeOnly && (!st.exportClause || !ts.isNamedExports(st.exportClause) || st.exportClause.elements.some((e) => !e.isTypeOnly))) edges.add(to);
          continue;
        }
        const clause = st.importClause;
        if (!clause) { edges.add(to); continue; }
        if (clause.isTypeOnly) continue;
        const bindings: [string, string][] = [];
        if (clause.name) bindings.push([clause.name.text, "default"]);
        const nb = clause.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) bindings.push([nb.name.text, "*"]);
        else if (nb) for (const e of nb.elements) if (!e.isTypeOnly) bindings.push([e.name.text, (e.propertyName ?? e.name).text]);
        for (const [local, imported] of bindings) if (typeUse.get(local) === false) { values.set(local, definer(to, imported)); edges.add(to); }
      }
    }
    out.set(path, { parsed: { path, sf } as Parsed, values, edges });
  }
  return out;
}

/** Strongly connected components; a file alone is its own. */
function components(g: Map<string, Set<string>>): Map<string, number> {
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), comp = new Map<string, number>();
  let n = 0, c = 0;
  const visit = (v: string): void => {
    index.set(v, n); low.set(v, n++); stack.push(v); on.add(v);
    for (const w of g.get(v) ?? []) {
      if (!index.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
    }
    if (low.get(v) === index.get(v)) { let w: string; do { w = stack.pop()!; on.delete(w); comp.set(w, c); } while (w !== v); c++; }
  };
  for (const v of g.keys()) if (!index.has(v)) visit(v);
  return comp;
}

/** Imported values read while a module loads, from a module that can lead back to the reader (the binding may not be set yet). */
function eagerHazards(g: Map<string, Node>, comp: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [path, node] of g) {
    const functions = new Map<string, TS.Node>();
    for (const st of node.parsed.sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) functions.set(st.name.text, st);
      if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations)
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) functions.set(d.name.text, d.initializer);
    }
    const seen = new Set<TS.Node>();
    const scan = (x: TS.Node, owner: string): void => {
      if (ts.isImportDeclaration(x) || ts.isExportDeclaration(x) || (ts.isTypeNode(x) && !ts.isExpressionWithTypeArguments(x)) || ts.isInterfaceDeclaration(x) || ts.isTypeAliasDeclaration(x)) return;
      if (ts.isFunctionLike(x)) return; // runs later
      if (ts.isCallExpression(x) || ts.isNewExpression(x)) { // a local function or a callback, called while loading, runs now
        for (let part of [x.expression, ...(x.arguments ?? [])]) {
          while (ts.isParenthesizedExpression(part)) part = part.expression;
          if (ts.isArrowFunction(part) || ts.isFunctionExpression(part)) ts.forEachChild(part, (y) => scan(y, owner));
        }
        const called = ts.isIdentifier(x.expression) ? functions.get(x.expression.text) : undefined;
        if (called && !seen.has(called)) { seen.add(called); ts.forEachChild(called, (y) => scan(y, owner)); }
      }
      if (ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x)) {
        const from = node.values.get(x.text);
        if (from && comp.get(from) === comp.get(path)) out.push(`${path}: ${owner} reads ${x.text} from ${from} while loading`);
      }
      ts.forEachChild(x, (y) => scan(y, owner));
    };
    for (const st of node.parsed.sf.statements) scan(st, nameOf(st)?.join(",") ?? "a statement");
  }
  return out;
}

function prove(plans: { family: Family; before: Parsed }[], after: Read, before: Read): boolean {
  let ok = true;
  const say = (pass: boolean, line: string): void => { if (!pass) ok = false; if (!pass || !QUIET) console.log(`${pass ? "ok  " : "FAIL"} ${line}`); };
  const added: string[] = [];
  for (const { family, before: old } of plans) {
    const facade = family.facade, name = facade.split("/").at(-1)!;
    const paths = [facade, ...Object.keys(family.modules).map((m) => pathOf(m, facade))];
    added.push(...paths);
    const gone = paths.filter((p) => after(p) === undefined);
    if (gone.length) { say(false, `${name}: missing after the split: ${gone.join(", ")}`); continue; }
    const now = paths.map((p) => parse(join(ROOT, p), after(p)!));
    const oldDecls = new Map(old.decls.map((d) => [d.names.join(","), d]));
    const newDecls = new Map<string, { d: Decl; p: Parsed }>(), dup: string[] = [];
    for (const p of now) for (const d of p.decls) { const k = d.names.join(","); if (newDecls.has(k)) dup.push(k); newDecls.set(k, { d, p }); }
    const lost = [...oldDecls.keys()].filter((k) => !newDecls.has(k)), extra = [...newDecls.keys()].filter((k) => !oldDecls.has(k));
    say(!lost.length && !extra.length && !dup.length, `${name}: ${oldDecls.size} top-level declarations before, ${newDecls.size} after (lost: ${lost.join(" ") || "none"}; new: ${extra.join(" ") || "none"}; twice: ${dup.join(" ") || "none"})`);
    const changed = [...oldDecls].filter(([k, d]) => newDecls.has(k) && newDecls.get(k)!.d.text !== d.text).map(([k]) => k);
    say(!changed.length, `${name}: text of each declaration, comments included, equal but for an added "export " (differs: ${changed.join(" ") || "none"})`);
    const own = new Set(old.decls.flatMap((d) => d.names));
    const fromFamily = (imp: Imp): string | null => (Object.keys(family.modules).some((m) => specOf(m, facade) === imp.from) ? `family:${imp.local}` : null);
    const wired = [...oldDecls].filter(([k, d]) => newDecls.has(k) && origins(old, d, () => null, own) !== origins(newDecls.get(k)!.p, newDecls.get(k)!.d, fromFamily, own)).map(([k]) => k);
    say(!wired.length, `${name}: every name a declaration uses comes from the same place as before (differs: ${wired.join(" ") || "none"})`);
    const wasOut = old.decls.filter((d) => d.exported).flatMap((d) => d.names.map((n) => `${d.typeOnly ? "type " : ""}${n}`)).sort();
    const top = now[0]!;
    const isOut = [...top.decls.filter((d) => d.exported).flatMap((d) => d.names.map((n) => `${d.typeOnly ? "type " : ""}${n}`)), ...top.reexports.map((r) => `${r.typeOnly ? "type " : ""}${r.name}`)].sort();
    say(wasOut.join() === isOut.join(), `${name}: ${wasOut.length} exports before, ${isOut.length} from the old path after, same names and same type or value`);
    const broken = top.reexports.filter((r) => !now.some((p) => p.path === join(ROOT, dirname(facade), r.from.endsWith(".ts") ? r.from : `${r.from}.tsx`) && p.decls.some((d) => d.exported && d.names.includes(r.local))));
    say(!broken.length, `${name}: every re-export points at an exported declaration (broken: ${broken.map((r) => r.name).join(" ") || "none"})`);
    const routes = (ps: Parsed[]): string => ps.flatMap((p) => [...p.src.matchAll(/\b(?:app|ctx\.app)\.(get|post|put|delete|patch|use)\(\s*(["`][^"`]*["`])/g)].map((m) => `${m[1]} ${m[2]}`)).join("\n");
    if (/routes\//.test(facade)) say(routes([old]) === routes(now), `${name}: ${routes([old]).split("\n").length} route registrations, same ones in the same order`);
  }
  const familyFiles = new Set(added);
  const was = graph(before, []), is = graph(after, added);
  const edges = (g: Map<string, Node>) => new Map([...g].map(([p, n]) => [p, n.edges]));
  const compWas = components(edges(was)), compIs = components(edges(is));
  // among the files of the split there is no cycle at all
  const inner = new Map([...is].filter(([p]) => familyFiles.has(p)).map(([p, n]) => [p, new Set([...n.edges].filter((e) => familyFiles.has(e)))]));
  const innerComp = components(inner), sizes = new Map<number, string[]>();
  for (const [p, c] of innerComp) sizes.set(c, [...(sizes.get(c) ?? []), p]);
  const loops = [...sizes.values()].filter((x) => x.length > 1);
  say(!loops.length, `no import cycle among the ${inner.size} files of the split${loops.length ? `: ${loops.map((l) => l.join(" <-> ")).join("; ")}` : ""}`);
  // outside them no file joins a cycle it was not in, and no two files become cyclic that were not
  const key = (comp: Map<string, number>, g: Map<string, Node>): Set<string> => {
    const groups = new Map<number, string[]>();
    for (const p of g.keys()) if (was.has(p)) groups.set(comp.get(p)!, [...(groups.get(comp.get(p)!) ?? []), p]);
    return new Set([...groups.values()].filter((x) => x.length > 1).flatMap((x) => x.flatMap((a) => x.filter((b) => a < b).map((b) => `${a} <-> ${b}`))));
  };
  const pairsWas = key(compWas, was), newPairs = [...key(compIs, is)].filter((x) => !pairsWas.has(x));
  say(!newPairs.length, `no file that was there before is newly in a cycle with another (${newPairs.slice(0, 4).join("; ") || "none"})`);
  const joined = [...familyFiles].filter((p) => !was.has(p) && [...familyFiles].some((f) => was.has(f) && compIs.get(f) === compIs.get(p) && [...is.keys()].filter((q) => compIs.get(q) === compIs.get(f)).length > 1));
  console.log(`note ${joined.length} new modules sit inside a cycle their old file was already in (through files outside the split that import the old path)`);
  const hazardWas = new Set(eagerHazards(was, compWas).map((h) => h.replace(/^\S+: /, "").replace(/ from \S+ while loading$/, "")));
  const hazards = eagerHazards(is, compIs).filter((h) => familyFiles.has(h.split(":")[0]!) || !hazardWas.has(h.replace(/^\S+: /, "").replace(/ from \S+ while loading$/, "")));
  say(!hazards.length, `no value read while loading from a module in the same cycle${hazards.length ? `:\n      ${hazards.join("\n      ")}` : ""}`);
  return ok;
}

// ---- running ----
const gitRead = (rev: string): Read => {
  const ref = (p: string): string | undefined => { try { return execFileSync("git", ["-C", ROOT, "show", `${rev}:${p}`], { encoding: "utf8", maxBuffer: 1 << 27, stdio: ["ignore", "pipe", "ignore"] }); } catch { return undefined; } };
  return ref;
};
const alreadySplit = FAMILIES.map((f) => Object.keys(f.modules).some((m) => existsSync(join(ROOT, pathOf(m, f.facade)))));
if (CHECK && alreadySplit.every(Boolean)) {
  const old = gitRead(AGAINST);
  const plans = FAMILIES.map((family) => ({ family, before: parse(join(ROOT, family.facade), old(family.facade) ?? stop(`${family.facade} is not in ${AGAINST}`)) }));
  // files outside the split are read as they are now on both sides; only the split files come from the revision
  const split = new Map(FAMILIES.flatMap((f) => [[f.facade, true] as const, ...Object.keys(f.modules).map((m) => [pathOf(m, f.facade), true] as const)]));
  const passed = prove(plans, diskRead, (p) => (split.has(p) ? old(p) : diskRead(p)));
  console.log(passed ? `check passed: the split equals ${AGAINST}` : "check FAILED");
  process.exit(passed ? 0 : 1);
}
if (alreadySplit.some(Boolean)) stop("part of the split is already on disk; start from unsplit files (git checkout the three files and remove the new ones), or use --check");
// --check compares with a commit, and undoing a split restores files from it: uncommitted work would fail the one and be lost to the other
if (!CHECK) {
  const dirty = execFileSync("git", ["-C", ROOT, "status", "--porcelain"], { encoding: "utf8" }).trimEnd();
  if (dirty) stop(`the working tree has uncommitted changes; commit or stash them first. Nothing was written.\n${dirty}`);
}
const plans = FAMILIES.map((f) => plan(f, diskRead(f.facade) ?? stop(`${f.facade} is missing`)));
const files = new Map(plans.flatMap((p) => [...p.files]));
const passed = prove(plans, (p) => files.get(p) ?? diskRead(p), diskRead);
for (const p of plans) for (const m of p.moved) if (!QUIET) console.log(`${String(m.lines).padStart(5)}  ${m.module.split("/").at(-1)}  (${m.names.length})`);
if (!passed) stop("a check failed; nothing was written");
if (CHECK) { console.log("check passed: the planned split equals the files on disk; nothing was written"); process.exit(0); }
for (const [path, text] of files) writeFileSync(join(ROOT, path), text);
if (!QUIET) console.log(`written: ${files.size} files. Prove it any time before committing: bun scripts/dev/split-hub-routes.ts --check`);
