// Splits five large files of loki-ts/src into sibling modules, moving whole top-level declarations by name.
// A new file because no existing script owns source moves.
//
//   bun scripts/dev/split-commands.ts                        split the working tree
//   bun scripts/dev/split-commands.ts --check [--base REV]   compare the working tree with REV (default HEAD)
//
// Needs loki-ts/node_modules. Each old file keeps its core and re-exports what moved, so import paths do not change.
// A declaration that is missing, new, or listed twice stops the run before anything is written: give it a home in PLAN.
// The split also needs those files committed, and points the lists that name verify_pr.ts at its new modules (follow).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import ts from "../../loki-ts/node_modules/typescript/lib/typescript.js";

const ROOT = resolve(import.meta.dir, "../..");

/** file -> module suffix -> declaration names. "keep" stays in the old file; suffix x goes to <old>_x.ts. */
const PLAN: Record<string, Record<string, string>> = {
  "loki-ts/src/commands/issues_run.ts": {
    keep: `issueComment RATE_LIMIT_RETRIES validIssueRow RawIssue othersReviewed issuesRun PLANNER_BLOCKED EXIT_WAIT splitWithReask
      slicePrintedReason runWithRetry EpicDeps runOneEpic startIssueEpic EpicCoreIn splitPreview oneLineText partsInOrder runPartsLocal
      startTextEpic runEpicCore wholeRunTooLarge prUrlIn proofIn keepReceipt noGovernor makeSessionTriage startParallel startMany
      issuesDeps runIssues CapPool runCapPool StartFrom StartAsk askedNow unrunNext takeStep followed reviewWork answerReview
      goOnWithNewest leftTaskBlock runThere canGoOn goOn unpublished withLocalRuns`,
    types: `GhIssue TriageDecision Triage GhResult IssuesRunDeps`,
    common: `parseJson clip lastLine githubSlug originSlug ghOf ghTimeoutMs prFailure askYesNo realOr run1 ghKey SLUG_RE runIssue
      runsIn ATTEMPT_ID recordEnv secs`,
    args: `IssuesRunArgs USAGE DEFAULT_LIMIT DEFAULT_PARALLEL epicParallel parseIssuesArgs manyIssueRefs`,
    triage: `TRIAGE_RE triageBrief parseTriage`,
    digest: `Row digestSummary renderIssuesDigest`,
    tries: `LastTry lastTryHolds personWrote goOnFile readTries writeTry`,
    holds: `HELD_HEADS holding CommentReceipt outcomeOfComment newestReceiptComment draftHolds DraftHolds FixRun FIX_RUN_OK fixRunOf
      latestAttempt isReviewHold adviceKey withAdviceNote uncutFinding`,
    continue: `FINDING_LEAD SEAL_REVIEW_HOLD ADVICE_MISSING forLoki attemptRoots ContinueFrom ContinueRecord CONTINUE_FILE
      withContinues lokiBranch readContinue withoutProof prepareContinue ContinuesAttempt continuesOf continuesLine priorProof
      builderReasons continuedWork failedCheckIsWork continueTaskBlock PR_CONTEXT_MAX`,
    open_pr: `OpenLokiPr OpenPrRead ListedPr coveredIssues coveringPr OPEN_PR_LIMIT PR_FIELDS OpenRow Connection completeNodes
      OPEN_BRANCHES_QUERY moreOpenPrs readOpenPr WHOLE_CHECK proofHere fixedSince withOpenPr openPrRecord OPEN_TASK UNREAD DONE
      STATED statedVerdict newestCommentRunId newestOutcome tipRunId bodyRunId`,
    claim: `SHA_ANY machineId ClaimSh claimArgv claimSh shWhy landedOf CLAIM_BEAT_MS HANDED_TTL_MS ClaimRef claimText readClaimRef
      asClaim ClaimTaken takeClaim claimForRunner dropClaim claimKeeper CLAIM_FILE ClaimRecord readClaim writeClaim heldClaim
      pushedBranchOf continueClaim claimOrigin CLAIM_USAGE runClaim`,
    close_older: `CLOSE_OLDER_ENV CLOSE_OLDER_NAME closeOlderOn olderUnverified worksOn REPLACES_FILE noteReplaces closeReplaced
      SeenPr olderOwn seeOwn ByOthers onlyLokis closeOlder`,
    record: `PRESET_RUN_ENV RECORD_END_ENV ISOLATED freshRunId leaseHolderLine issueOfRecord subRun RecordSession recordSession`,
    managed: `deepPids REAPER_SH makeWorktrees ManagedBase KeptReason KEPT_WORDS ManagedEnd checkoutBase mirrorBase freshStart
      excludeLoki addManaged managedIdentity RUN_ID_RE trustedBase managedTargetRefusal integrationRefusal managedCleanup
      cleanRemove finishManaged inRepos endRunsOf keepPatch reapManaged copyRun runEndFacts recordEnd issueStatus workRefOfLog`,
  },
  "loki-ts/src/commands/verify_pr.ts": {
    keep: `runAddress ADDRESS_USAGE USAGE runVerifyPr judgePr judgePrBody judgePrSteps Later notMeasured voidIfMoved heldByFinding
      BASE_ROUTE_RUNS BASE_ROUTE_FILES realDeps judgeOnce judgeMerged resultRecord pinnedCommit pinnedSummary claimWorker
      claimSelection runPinned queueObservations VerifiedGroupReceipt verifyGroup`,
    types: `PrRef PrMeta Checkout MergeResult IssueInfo PackageSuites SandboxOpts CiSetup SetupResult VprKind VerifyPhase PullState
      VerifyPrDeps LabelV2Reading CaseState IssueExample OBSTACLES VerifyPrResult PrBlocked`,
    result: `passedChecks compareExamples prDecision prRoute Shown firstErrorText missingText errorTail withFirstError isNamed
      treeHas LINE_RULE NOT_SHOWN_TEXT TESTED_TEXT prName EXPLAIN_MAX_LINES explainLines receiptStatus PR_EXIT exitCodeFor
      CheckKind externalId CheckRun checkRunFor readResultFile pasteLines PASTE_PATH`,
    github: `parsePrRef ghEnv ghTimeoutMs sh ghToken ghText basicAuth redact envTokens issueExec defaultIssue SHA branchTip
      changeAuthors Account Edited personOf versionsOf EDITS_QUERY editHistory defaultCurrent pinnedCurrent receiptKeys
      defaultFindings PR_FILES_MAX mergedOnto defaultPrMeta fetchEnv gitTooOldForToken refusedFetch defaultCheckout postCheckRun
      isBranchName`,
    files: `textMatchesOrUnreadable SUBSTITUTE_DIR configRefs sideText runnerConfigChanged treeSymlinks proofLinkTargets inAny
      lstatOr blockedParent treeWith outsideOfTrees testTextOf readText listDir readJson parents shq FENCE_MAX FENCE_FILE_BYTES
      FENCE_TOTAL_BYTES fenceProblem placeFences`,
    toolchain: `bootRecord Yaml readYaml yamlMap REFUSED_ENV ciSetup vprTimeout defaultSandbox VPR_IMAGES VPR_VERSIONS
      statedVersions fitsRange versionImage MANIFEST_KIND ownerKind pickImage dockerBin ensureImage issueRunner runnerCapabilities
      IssueRuntime issueRuntime ISSUE_RED_EXIT`,
    install: `LOCKFILES packageJsons COREPACK_VERSION BUILD_LINE BUILD_FILE BUILT_FILE allowedBuilds BUILD_SCRIPT NOT_INSTALLED PIP
      requirementFiles requirementItems installPlan privatePackages sameBytes PM_SETTINGS WORKSPACE_DEPS requirementLines archiveUrl
      plainSpec specsOf lockSources headSettingsProblem Built builtIn lockEntry takeBuilt defaultInstall BUN_VERSION`,
    suites: `suiteReport nearestPkg defaultPackageSuites OwnTestGroup scriptConfig JS_FILE PY_FILE hasOwnTestRunner ownTestGroups
      TEST_SCAN_MAX listTests suggestCheck DEPS_FILE`,
    init: `HANDOFF_MAX runnerLabels initWorkflow keptSettings serverWorkflow CALLER proofFilesLine newFileLink LINK_MAX lokiVersion
      notOnDefaultBranch FIT_MAX_FILES fitLines INIT_USAGE InitArgs parseInitArgs runInit`,
  },
  "loki-ts/src/commands/queue.ts": {
    keep: `runQueue controlQueue controlSub campaignCommand pinnedWorkerCommand workerPins workerSlug workerId makeDefaultRunner
      controlWork preparePart providerWaitOf pushPart notesIn answeredByEnv closeStopped finishId CAP_PROMISED takeBack ANSI_RE`,
    types: `QueueItem RunResult GovernorReading QueueDeps RunOpts ItemResult DigestRow Skipped ControlInject CpItem Cp LookSaid
      PartPrep WorkerIdentity`,
    store: `MAX_PARALLEL REF_RE prIn normalizeRef queuePath readQueue quarantineCorruptQueue writeQueue queueAdd queueRemove
      queueClear formatAge queueList`,
    usage: `QUEUE_SUBCOMMANDS QUEUE_RUN_FLAGS QUEUE_USAGE QUEUE_WORK_FLAGS parseMaxTotalCost renderDigest`,
    run: `unknownRunArg queueRun`,
    runner: `governorReport defaultUsageReading GovernorReport governorReadingFromReport defaultGovernor newestRecord
      RUN_TOKEN_LIFE_MS runHubEnv program runnerEnv itemTimeoutMin queueKillGraceMs queueStartArgs handTo`,
    control_plane: `queueControlOn controlPlane leased aboutItem goalOnlyItem goalRecoveryHold reviewGoalItem openItems
      LOCAL_REPO_OWNER isLocalRepo checkoutRepo foreignRepo qualify itemKey`,
    items: `enqueueRef moveFileItems offlinePath OfflineRun readOffline writeOffline cancelRanOffline controlAdd controlList
      controlUnhold controlRemove`,
    payment: `PaymentOrder PaymentApproval paymentApproval submitPayment workPayment`,
    goal: `GOAL_WORK_USAGE GOAL_UUID goalDigest goalObject givenGoalOutput workGoal`,
    lock: `LOCK_TTL_MS LOCK_GRACE_MS LockRead readLock lockText lockHolder takeCheckoutLock refreshCheckoutLock dropCheckoutLock`,
    look: `readLook lookItem itemStartFlags answerArgv anyRepoOn queueBrief feedbackTestEnv itemPlace itemLeaseSec backoffMs
      itemPollMs`,
    campaign: `CAMPAIGN_USAGE CAMPAIGN_FILE_MAX_BYTES CAMPAIGN_MAX_ITEMS CAMPAIGN_BATCH parseCampaignItems CampOpts
      parseCampaignArgs campLine campaignByName printStatus readCampaignFile checkoutProblem createInstructionCampaign prepareTask`,
  },
  "loki-ts/src/ship/cli.ts": {
    keep: `printMove keysFrom PlanRow planCmd yesCmd holdsCmd approveCmd incidentCmd watchCmd MONITOR_FLAGS FLAGS DEPLOY_WORDS
      runDeployCli`,
    shared: `Args SWITCHES argsOf out err usage Usage need environment commit person byPerson short answerWith`,
    help: `HELP`,
    program: `STEP_WORDS printEffects printProgram localReview showPlan programCmd`,
    history: `gitopsHere environmentsCmd checksSay programSays gitopsHistorySay agreedSay historyCmd`,
    secrets: `SECRETS_HELP secretsCmd`,
    outcome: `outcomeCmd previewText reconcileWriteCmd reconcileRunCmd reconcileDataCmd`,
    policy: `MERGE_HELP gh runMergePolicyCli`,
    journeys: `JOURNEYS_HELP checkAt propose runJourneysCli`,
    deliver: `DELIVER_HELP deliverOnCmd deliverOffCmd deliverUndoCmd readWorkerReceipts runDeliverCli`,
  },
  // The walk (forward, reverse, monitor, measurement, plan) calls itself in a ring and holds every write with its guard: it stays.
  "loki-ts/src/ship/program_deploy.ts": {
    keep: `programSteps programExpectation programRecord busyAt rehearsalTarget rehearsalChanged stagedOnce
      verifyMergedRehearsal mergedEvidence stepMove result placeIn buildBinding actOfProgram writerProtectedMembers begin repoOf
      writerReview writerModeHold checkMode heldAt effectsAt observations sameStatement checkoutDigest checkoutHold runsOf
      completeHandoff signedHandoff phaseHold reversePrefix phaseRun promotionHold checkPhaseHealth reopenMonitor monitorProgram
      recheckServing changedOutcome installedMember receiverPending receiverPins pairedReceiverRead installationPins priorMiss
      measurementInstallation checkMeasurementAsk matchesAgreedGoal measurementContext historicalProgramMeasurement
      applyProgramAdjustment programMeasurement measuredProgramOutcome activeProgram current stale undo restoredTogether
      interruptedPreview previewStart printable planProgram deployProgram forwardOutcome checkForward forward rollBackProgram reverse`,
    types: `ProgramStepMove PhaseHealth ProgramMove Ask Phases Review WriterTerminalPin ProtectedWriterGroup WriterTerminalAuthority
      Walk Observation LocalHost LocalChecks LocalMonitor MonitorRecovery ParentMove MonitorAsk MonitorResult MeasurementAsk
      InstalledMember PairedReceiverRead`,
    statement: `writerTerminalDigest ID words folderOf sameBase programPlace writerHold bindWriterAuthority readProgramBuilds sha256
      digestField keyProblem`,
    effects: `PAIR_BYTES SIGNED_RECEIVER_BYTES EFFECT_KEYS REPORT_FIELDS OBSERVATION_KEYS PAIR_KEYS SIGNED_KEYS operationSet
      operationDigest readIntake intakeDir rememberIntake keptOrders differingOrders mismatch intakeExpectation matchEffects
      paymentRows hostedPayments signedOutcome readEffects`,
  },
};
const fail = (m: string): never => { console.error(`split-commands: ${m}`); process.exit(1); };
const words = (s: string): string[] => s.split(/\s+/).filter(Boolean);
const parse = (file: string, text: string): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const moduleFile = (old: string, suffix: string): string => old.replace(/\.ts$/, `_${suffix}.ts`);
const specOf = (file: string): string => `./${basename(file)}`;

function namesOf(s: ts.Statement, sf: ts.SourceFile): string[] {
  if (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) return [];
  if (ts.isVariableStatement(s)) {
    const of = (n: ts.BindingName): string[] => ts.isIdentifier(n) ? [n.text] : n.elements.flatMap((e) => ts.isBindingElement(e) ? of(e.name) : []);
    return s.declarationList.declarations.flatMap((d) => of(d.name));
  }
  if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) return [s.name.text];
  return fail(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(s.getStart()).line + 1} is a top-level statement with no name; this split has no home for it`);
}

/** Where a statement's text ends, counting a comment on its last line. */
const endOf = (text: string, s: ts.Statement): number => ts.getTrailingCommentRanges(text, s.end)?.at(-1)?.end ?? s.end;
/** Each statement with its own comments: from the end of the one before to its own end. */
function chunks(sf: ts.SourceFile): { s: ts.Statement; from: number; to: number }[] {
  let at = 0;
  return sf.statements.map((s) => { const c = { s, from: at, to: endOf(sf.text, s) }; at = c.to; return c; });
}

type Binding = { spec: string; imported: string; typeOnly: boolean };
type Use = { value: boolean };
type Unit = { names: string[]; s: ts.Statement; text: string; exported: boolean; typeKind: boolean; imports: Map<string, Use>; locals: Map<string, Use> };
type Analysis = { sf: ts.SourceFile; units: Unit[]; bindings: Map<string, Binding>; reexported: Set<string> };

const hasExport = (s: ts.Statement): boolean => ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** Every declaration of one file with the imports and sibling declarations it really refers to (shadowed names do not count). */
function analyze(file: string, text: string): Analysis {
  const sf = parse(file, text);
  const host = ts.createCompilerHost({});
  host.getSourceFile = (f) => (resolve(f) === resolve(file) ? sf : undefined);
  host.fileExists = (f) => resolve(f) === resolve(file);
  const checker = ts.createProgram([file], { noResolve: true, noLib: true, types: [], target: ts.ScriptTarget.Latest }, host).getTypeChecker();

  const bindings = new Map<string, Binding>(), importSyms = new Map<ts.Symbol, string>(), localSyms = new Map<ts.Symbol, string>(), reexported = new Set<string>();
  const bind = (id: ts.Identifier, b: Binding): void => { bindings.set(id.text, b); importSyms.set(checker.getSymbolAtLocation(id)!, id.text); };
  for (const s of sf.statements) {
    if (ts.isImportDeclaration(s)) {
      const c = s.importClause, spec = (s.moduleSpecifier as ts.StringLiteral).text;
      if (!c) continue;
      if (c.name) bind(c.name, { spec, imported: "default", typeOnly: c.isTypeOnly });
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) bind(c.namedBindings.name, { spec, imported: "*", typeOnly: c.isTypeOnly });
      else if (c.namedBindings) for (const e of c.namedBindings.elements) bind(e.name, { spec, imported: (e.propertyName ?? e.name).text, typeOnly: c.isTypeOnly || e.isTypeOnly });
      continue;
    }
    if (ts.isExportDeclaration(s)) continue;
    for (const n of namesOf(s, sf)) {
      const d = ts.isVariableStatement(s) ? s.declarationList.declarations.find((x) => ts.isIdentifier(x.name) && x.name.text === n)?.name : (s as ts.FunctionDeclaration).name;
      const sym = d && checker.getSymbolAtLocation(d);
      if (!sym) fail(`${file}: cannot resolve the declaration of ${n}`);
      localSyms.set(sym!, n);
    }
  }
  const units: Unit[] = chunks(sf).filter((c) => !ts.isImportDeclaration(c.s) && !ts.isExportDeclaration(c.s)).map(({ s, from, to }) => {
    const names = namesOf(s, sf), imports = new Map<string, Use>(), locals = new Map<string, Use>();
    const note = (m: Map<string, Use>, n: string, value: boolean): void => { const u = m.get(n) ?? { value: false }; u.value ||= value; m.set(n, u); };
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n)) {
        const sym = ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
        let typed = false;
        // A class `extends` needs the value; every other type position does not.
        for (let p: ts.Node = n; p !== s; p = p.parent) if (ts.isTypeNode(p) && !(ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent) && p.parent.token === ts.SyntaxKind.ExtendsKeyword && ts.isClassLike(p.parent.parent))) { typed = true; break; }
        if (sym && importSyms.has(sym)) note(imports, importSyms.get(sym)!, !typed);
        else if (sym && localSyms.has(sym) && !names.includes(localSyms.get(sym)!)) note(locals, localSyms.get(sym)!, !typed);
      }
      ts.forEachChild(n, visit);
    };
    visit(s);
    return { names, s, text: text.slice(from, to), exported: hasExport(s), typeKind: ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s), imports, locals };
  });
  for (const s of sf.statements) if (ts.isExportDeclaration(s) && !s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause))
    for (const e of s.exportClause.elements) reexported.add((e.propertyName ?? e.name).text);
  return { sf, units, bindings, reexported };
}

/** `import ... from spec` holding only the wanted names; a name used only as a type is imported as a type. */
function importText(s: ts.ImportDeclaration, wanted: Map<string, Use>): string {
  const c = s.importClause!, parts: string[] = [], all: boolean[] = [];
  const mark = (n: string, typeOnly: boolean): boolean => { const t = typeOnly || !wanted.get(n)!.value; all.push(t); return t; };
  if (c.name && wanted.has(c.name.text)) { mark(c.name.text, c.isTypeOnly); parts.push(c.name.text); }
  if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) {
    if (wanted.has(c.namedBindings.name.text)) { mark(c.namedBindings.name.text, c.isTypeOnly); parts.push(`* as ${c.namedBindings.name.text}`); }
  } else if (c.namedBindings) {
    const els = c.namedBindings.elements.filter((e) => wanted.has(e.name.text)).map((e) => ({ e, t: mark(e.name.text, c.isTypeOnly || e.isTypeOnly) }));
    const whole = all.every(Boolean);
    if (els.length) parts.push(`{ ${els.map(({ e, t }) => `${t && !whole ? "type " : ""}${e.propertyName ? `${e.propertyName.text} as ` : ""}${e.name.text}`).join(", ")} }`);
  }
  return parts.length ? `import ${all.every(Boolean) ? "type " : ""}${parts.join(", ")} from ${s.moduleSpecifier.getText()};` : "";
}

const siblingImport = (names: Map<string, Use>, spec: string): string => {
  const whole = [...names.values()].every((u) => !u.value);
  return `import ${whole ? "type " : ""}{ ${[...names].map(([n, u]) => `${!u.value && !whole ? "type " : ""}${n}`).join(", ")} } from "${spec}";`;
};

/** A unit's text, exported when another module needs it. */
function withExport(u: Unit, need: boolean): string {
  if (!need || u.exported) return u.text;
  const at = u.text.indexOf(u.s.getText());
  return `${u.text.slice(0, at)}export ${u.text.slice(at)}`;
}

/** The new contents of every file of one split. Writes nothing: a problem stops the run. */
function plan(old: string): Map<string, string> {
  const a = analyze(old, readFileSync(join(ROOT, old), "utf8"));
  const home = new Map<string, string>();
  for (const [mod, list] of Object.entries(PLAN[old]!)) for (const n of words(list)) {
    if (home.has(n)) fail(`${old}: ${n} is listed in both ${home.get(n)} and ${mod}`);
    home.set(n, mod);
  }
  const declared = a.units.flatMap((u) => u.names);
  const homeless = declared.filter((n) => !home.has(n)), missing = [...home.keys()].filter((n) => !declared.includes(n));
  if (homeless.length || missing.length) fail(`${old}:${homeless.length ? `\n  new, with no home in PLAN: ${homeless.join(" ")}` : ""}${missing.length ? `\n  in PLAN but not declared: ${missing.join(" ")}` : ""}`);
  const modOf = (u: Unit): string => {
    const mods = new Set(u.names.map((n) => home.get(n)!));
    if (mods.size > 1) fail(`${old}: ${u.names.join(", ")} are one statement and need one home`);
    return [...mods][0]!;
  };

  // No module may import the old file at run time, and the new modules must not import one another in a ring.
  const edges = new Map<string, Map<string, string>>();
  for (const u of a.units) for (const [n, use] of u.locals) {
    const from = modOf(u), to = home.get(n)!;
    if (from === to || from === "keep" || !use.value) continue;
    if (to === "keep") fail(`${old}: ${u.names[0]} (module ${from}) uses ${n}, which stays in the old file; that would be an import cycle`);
    if (!edges.has(from)) edges.set(from, new Map());
    edges.get(from)!.set(to, `${u.names[0]} uses ${n}`);
  }
  const done = new Set<string>(), walk = (m: string, path: string[]): void => {
    if (path.includes(m)) fail(`${old}: import cycle among new modules: ${[...path.slice(path.indexOf(m)), m].map((x, i, r) => (i + 1 < r.length ? `${x} (${edges.get(x)!.get(r[i + 1]!)})` : x)).join(" -> ")}`);
    if (done.has(m)) return;
    for (const to of edges.get(m)?.keys() ?? []) walk(to, [...path, m]);
    done.add(m);
  };
  for (const m of edges.keys()) walk(m, []);

  const needsExport = new Set<string>(), mods = Object.keys(PLAN[old]!);
  for (const u of a.units) for (const n of u.locals.keys()) if (home.get(n) !== modOf(u)) needsExport.add(n);
  for (const n of a.reexported) if (home.has(n) && home.get(n) !== "keep") needsExport.add(n);

  const importsFor = (mine: Unit[], mod: string, extra: Set<string>): { external: Map<ts.ImportDeclaration, string>; siblings: string[] } => {
    const ext = new Map<string, Use>(), sib = new Map<string, Map<string, Use>>();
    const note = (m: Map<string, Use>, n: string, value: boolean): void => { const x = m.get(n) ?? { value: false }; x.value ||= value; m.set(n, x); };
    for (const u of mine) {
      for (const [n, use] of u.imports) note(ext, n, use.value);
      for (const [n, use] of u.locals) if (home.get(n) !== mod) { const to = home.get(n)!; if (!sib.has(to)) sib.set(to, new Map()); note(sib.get(to)!, n, use.value); }
    }
    for (const n of extra) {
      if (a.bindings.has(n)) note(ext, n, true);
      else if (home.has(n) && home.get(n) !== mod) { const to = home.get(n)!; if (!sib.has(to)) sib.set(to, new Map()); note(sib.get(to)!, n, true); }
    }
    const external = new Map<ts.ImportDeclaration, string>();
    for (const s of a.sf.statements) if (ts.isImportDeclaration(s) && s.importClause) external.set(s, importText(s, ext));
    const siblings = mods.filter((m) => sib.has(m)).map((m) => siblingImport(sib.get(m)!, specOf(m === "keep" ? old : moduleFile(old, m))));
    return { external, siblings };
  };

  const out = new Map<string, string>();
  for (const mod of mods) {
    if (mod === "keep") continue;
    const mine = a.units.filter((u) => modOf(u) === mod);
    if (!mine.length) continue;
    const file = moduleFile(old, mod);
    if (existsSync(join(ROOT, file))) fail(`${file} is already there; the split runs once, on unsplit files`);
    const { external, siblings } = importsFor(mine, mod, new Set());
    const head = [...external.values(), ...siblings].filter(Boolean).join("\n");
    const body = mine.map((u) => withExport(u, u.names.some((n) => needsExport.has(n))).replace(/^\n+/, "")).join("\n\n");
    out.set(file, `${head}${head ? "\n\n" : ""}${body}\n`);
  }

  // The old file: its own text without what moved, imports narrowed to what it still uses, then the imports and re-exports of the moved names.
  const kept = a.units.filter((u) => modOf(u) === "keep");
  const { external, siblings } = importsFor(kept, "keep", a.reexported);
  // An import nobody used before the split stays as it was.
  const usedBefore = new Set([...a.units.flatMap((u) => [...u.imports.keys()]), ...a.reexported]);
  const reexports: string[] = [];
  for (const mod of mods) {
    if (mod === "keep") continue;
    const moved = a.units.filter((u) => modOf(u) === mod && u.exported);
    const spec = specOf(moduleFile(old, mod));
    const values = moved.filter((u) => !u.typeKind).flatMap((u) => u.names), types = moved.filter((u) => u.typeKind).flatMap((u) => u.names);
    if (values.length) reexports.push(`export { ${values.join(", ")} } from "${spec}";`);
    if (types.length) reexports.push(`export type { ${types.join(", ")} } from "${spec}";`);
  }
  const all = chunks(a.sf), lastImport = all.map((c) => ts.isImportDeclaration(c.s)).lastIndexOf(true);
  let text = "";
  all.forEach((c, i) => {
    const chunk = a.sf.text.slice(c.from, c.to);
    if (ts.isImportDeclaration(c.s)) {
      const clause = c.s.importClause;
      const bound = clause ? [clause.name?.text, ...(clause.namedBindings ? (ts.isNamespaceImport(clause.namedBindings) ? [clause.namedBindings.name.text] : (clause.namedBindings as ts.NamedImports).elements.map((e) => e.name.text)) : [])].filter((n): n is string => !!n) : [];
      const next = external.get(c.s);
      const unchanged = !clause || bound.every((n) => !usedBefore.has(n) || kept.some((u) => u.imports.has(n)) || a.reexported.has(n));
      const own = c.s.getText(), lead = chunk.slice(0, chunk.indexOf(own)), tail = chunk.slice(chunk.indexOf(own) + own.length);
      text += unchanged ? chunk : next ? `${lead}${next}${tail}` : `${lead}${tail}`;
    } else {
      const u = a.units.find((x) => x.s === c.s);
      if (!u) text += chunk;
      else if (modOf(u) === "keep") text += withExport(u, u.names.some((n) => needsExport.has(n)));
    }
    if (i === lastImport) text += `\n${[...siblings, ...reexports].join("\n")}`;
  });
  out.set(old, `${text}${a.sf.text.slice(all.at(-1)!.to).replace(/^\n*/, "\n")}`);
  return out;
}

/** git status of everything the split reads or writes; anything listed stops the run. */
function requireClean(): void {
  const paths = [...Object.keys(PLAN).flatMap((old) => [old, old.replace(/\.ts$/, "_*.ts")]), ...Object.keys(follow([]))];
  const dirty = execFileSync("git", ["-C", ROOT, "status", "--porcelain", "--", ...paths], { encoding: "utf8" }).trimEnd();
  if (dirty) fail(`commit or set aside these first:\n${dirty}`);
}

/** The new text of each file that names verify_pr.ts for code that moves out of it. `made` is what the split writes; [] only asks which files. */
function follow(made: string[]): Record<string, (text: string) => string> {
  const mods = made.filter((f) => f.startsWith("loki-ts/src/commands/verify_pr_")).map((f) => f.slice("loki-ts/src/".length, -".ts".length)).sort();
  const swap = (file: string, anchor: string, next: string) => (text: string): string => {
    if (text.split(anchor).length !== 2) fail(`${file}: expected exactly one ${anchor.trim()}`);
    return text.replace(anchor, () => next);
  };
  const gate = "scripts/release_evidence.py", ci = ".github/workflows/controls-evidence.yml", census = "tests/min/fixtures/fv-cheats.ts";
  const path = "      - loki-ts/src/commands/verify_pr.ts\n", word = `"commands/verify_pr.ts": [1, "the kind of`;
  return {
    [gate]: swap(gate, `"commands/verify_pr", `, `"commands/verify_pr", ${mods.map((m) => `"${m}", `).join("")}`),
    [ci]: swap(ci, path, `${path}      - loki-ts/src/commands/verify_pr_*.ts\n`),
    [census]: swap(census, word, word.replace("verify_pr.ts", "verify_pr_result.ts")),
  };
}

// ---- --check --------------------------------------------------------------------------------------------------------------------------

type Read = (file: string) => string | null;

/** Every declaration of a family of files: its text without the export keyword, and what each name in it refers to. */
function declarations(old: string, files: string[], read: Read): Map<string, string> {
  const family = new Set([old, ...files].map(specOf)), out = new Map<string, string>();
  for (const f of files) {
    const a = analyze(f, read(f)!);
    for (const u of a.units) {
      const key = u.names.join(",");
      if (out.has(key)) fail(`check: ${key} is declared twice in the files split from ${old}`);
      const own = u.s.getText(), at = u.text.indexOf(own);
      const bare = `${u.text.slice(0, at)}${own.replace(/^export\s+/, "")}${u.text.slice(at + own.length)}`.trim();
      const refs = [
        ...[...u.locals.keys()].map((n) => `${n}=local`),
        ...[...u.imports.keys()].map((n) => { const b = a.bindings.get(n)!; return family.has(b.spec) ? `${b.imported}=local` : `${n}=${b.spec}#${b.imported}`; }),
      ].sort();
      out.set(key, `${bare}\n${refs.join("\n")}`);
    }
  }
  return out;
}

/** The names the old file exports, with whether each is a type. */
function exportsOf(old: string, read: Read): string[] {
  const sf = parse(old, read(old)!), out: string[] = [];
  for (const s of sf.statements) {
    if (ts.isExportDeclaration(s)) {
      if (!s.exportClause || !ts.isNamedExports(s.exportClause)) out.push(s.getText().replace(/\s+/g, " "));
      else for (const e of s.exportClause.elements) out.push(`${s.isTypeOnly || e.isTypeOnly ? "type " : ""}${e.name.text}`);
    } else if (!ts.isImportDeclaration(s) && hasExport(s)) {
      const type = ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s);
      out.push(...namesOf(s, sf).map((n) => `${type ? "type " : ""}${n}`));
    }
  }
  return out.sort();
}

/** Run-time relative imports of one file: type-only and dynamic imports load nothing while the module is read. */
function runtimeImports(file: string, sf: ts.SourceFile, read: Read): { to: string; names: string[] }[] {
  const out: { to: string; names: string[] }[] = [];
  for (const s of sf.statements) {
    if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) continue;
    const spec = (s.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith(".")) continue;
    let names: string[] = [];
    if (ts.isImportDeclaration(s)) {
      const c = s.importClause;
      if (c?.isTypeOnly) continue;
      if (c?.name) names.push(c.name.text);
      if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) names.push(c.namedBindings.name.text);
      else if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) names.push(...c.namedBindings.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text));
      if (c && !names.length) continue;
    } else if (s.isTypeOnly || (s.exportClause && ts.isNamedExports(s.exportClause) && s.exportClause.elements.every((e) => e.isTypeOnly))) continue;
    const base = relative(ROOT, resolve(ROOT, dirname(file), spec));
    const to = [base, `${base}.ts`, `${base}/index.ts`].find((p) => p.endsWith(".ts") && read(p) !== null);
    if (to) out.push({ to, names });
  }
  return out;
}

/** Imported names a module reads while it loads, following local functions it calls then. */
function loadReads(sf: ts.SourceFile, imported: Set<string>): Set<string> {
  const fns = new Map<string, ts.Node>(), reads = new Set<string>(), seen = new Set<ts.Node>();
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && s.name) fns.set(s.name.text, s);
    if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) fns.set(d.name.text, d.initializer);
  }
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
    if (ts.isFunctionLike(n)) {
      // A function passed to a call may run at once; one that is only declared or stored does not.
      if (!(ts.isCallExpression(n.parent) || ts.isNewExpression(n.parent))) return;
    }
    if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
      if (imported.has(n.text)) reads.add(n.text);
      const f = fns.get(n.text);
      if (f && ts.isCallExpression(n.parent) && n.parent.expression === n && !seen.has(f)) { seen.add(f); ts.forEachChild(f, visit); }
    }
    ts.forEachChild(n, visit);
  };
  for (const s of sf.statements) visit(s);
  return reads;
}

/** Strongly connected components of the run-time import graph, and the load-time reads inside them, with each new module named as its old file. */
function graph(roots: string[], read: Read, originOf: (f: string) => string): { together: Set<string>; reads: Set<string> } {
  const nodes = new Map<string, { sf: ts.SourceFile; edges: { to: string; names: string[] }[] }>(), todo = [...roots];
  while (todo.length) {
    const f = todo.pop()!;
    if (nodes.has(f)) continue;
    const sf = parse(f, read(f)!), edges = runtimeImports(f, sf, read);
    nodes.set(f, { sf, edges });
    todo.push(...edges.map((e) => e.to));
  }
  let next = 0;
  const index = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), component = new Map<string, number>();
  const visit = (v: string): void => {
    index.set(v, next); low.set(v, next++); stack.push(v); on.add(v);
    for (const { to } of nodes.get(v)!.edges) {
      if (!index.has(to)) { visit(to); low.set(v, Math.min(low.get(v)!, low.get(to)!)); }
      else if (on.has(to)) low.set(v, Math.min(low.get(v)!, index.get(to)!));
    }
    if (low.get(v) === index.get(v)) for (let w = ""; w !== v;) { w = stack.pop()!; on.delete(w); component.set(w, index.get(v)!); }
  };
  for (const f of nodes.keys()) if (!index.has(f)) visit(f);
  const groups = new Map<number, string[]>();
  for (const [f, c] of component) groups.set(c, [...(groups.get(c) ?? []), f]);
  const together = new Set<string>(), reads = new Set<string>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const origins = [...new Set(members.map(originOf))].sort();
    for (const x of origins) for (const y of origins) if (x < y) together.add(`${x} <-> ${y}`);
    for (const f of members) {
      const { sf, edges } = nodes.get(f)!;
      const from = new Map(edges.filter((e) => component.get(e.to) === component.get(f)).flatMap((e) => e.names.map((n) => [n, e.to] as const)));
      for (const n of loadReads(sf, new Set(from.keys()))) reads.add(`${originOf(f)} reads ${n} of ${originOf(from.get(n)!)} while loading`);
    }
  }
  return { together, reads };
}

function check(base: string): void {
  const git = (...args: string[]): string => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "ignore"] });
  const tree = new Set(git("ls-tree", "-r", "--name-only", base).split("\n"));
  const cache = new Map<string, string | null>();
  const before: Read = (f) => { if (!cache.has(f)) cache.set(f, tree.has(f) ? git("show", `${base}:${f}`) : null); return cache.get(f)!; };
  const after: Read = (f) => (existsSync(join(ROOT, f)) && f.endsWith(".ts") ? readFileSync(join(ROOT, f), "utf8") : null);
  const origin = new Map<string, string>(), problems: string[] = [];
  let count = 0;
  for (const old of Object.keys(PLAN)) {
    const added = Object.keys(PLAN[old]!).filter((m) => m !== "keep").map((m) => moduleFile(old, m)).filter((f) => !tree.has(f) && after(f) !== null);
    if (!added.length) fail(`check: ${old} is not split in the working tree (compare with --base REV once the split is committed)`);
    for (const f of added) origin.set(f, old);
    const siblings = readdirSync(join(ROOT, dirname(old))).map((n) => join(dirname(old), n)).filter((f) => f.startsWith(old.replace(/\.ts$/, "_")) && !tree.has(f) && !added.includes(f));
    if (siblings.length) problems.push(`not in PLAN: ${siblings.join(" ")}`);
    const a = declarations(old, [old], before), b = declarations(old, [old, ...added], after);
    for (const k of a.keys()) if (!b.has(k)) problems.push(`${old}: ${k} is gone`); else if (a.get(k) !== b.get(k)) problems.push(`${old}: the text or the references of ${k} changed`);
    for (const k of b.keys()) if (!a.has(k)) problems.push(`${old}: ${k} is new`);
    const was = exportsOf(old, before), now = exportsOf(old, after);
    if (was.join("\n") !== now.join("\n")) problems.push(`${old}: exports differ; lost: ${was.filter((n) => !now.includes(n)).join(" ")} gained: ${now.filter((n) => !was.includes(n)).join(" ")}`);
    // Inside one split the run-time imports must stay a tree downwards: no new module back to the old file, no ring among them.
    const family = new Set([old, ...added]), clear = new Set<string>();
    const ring = (f: string, path: string[]): void => {
      if (path.includes(f)) { problems.push(`import cycle inside the split: ${[...path.slice(path.indexOf(f)), f].join(" -> ")}`); return; }
      if (clear.has(f)) return;
      for (const { to } of runtimeImports(f, parse(f, after(f)!), after)) if (family.has(to)) ring(to, [...path, f]);
      clear.add(f);
    };
    ring(old, []);
    for (const f of added) ring(f, []);
    count += a.size;
    console.log(`${old}: ${a.size} declarations, ${was.length} exports, ${added.length} new modules`);
  }
  const originOf = (f: string): string => origin.get(f) ?? f;
  const g0 = graph(Object.keys(PLAN), before, originOf), g1 = graph([...Object.keys(PLAN), ...origin.keys()], after, originOf);
  for (const p of g1.together) if (!g0.together.has(p)) problems.push(`added import cycle: ${p}`);
  for (const r of g1.reads) if (!g0.reads.has(r)) problems.push(`added load-time read inside a cycle: ${r}`);
  if (problems.length) fail(`check failed:\n  ${problems.join("\n  ")}`);
  console.log(`check passed: ${count} declarations equal in text and references, exports equal, no import cycle added`);
}

const argv = process.argv.slice(2);
if (argv.includes("--check")) {
  const at = argv.indexOf("--base");
  check(at >= 0 ? argv[at + 1] ?? fail("--base needs a revision") : "HEAD");
} else if (argv.length) fail(`unknown argument ${argv[0]}`);
else {
  requireClean();
  const files = new Map(Object.keys(PLAN).flatMap((old) => [...plan(old)]));
  for (const [f, edit] of Object.entries(follow([...files.keys()]))) files.set(f, edit(readFileSync(join(ROOT, f), "utf8")));
  for (const [f, text] of files) writeFileSync(join(ROOT, f), text);
  for (const [f, text] of [...files].sort()) console.log(`${String(text.split("\n").length - 1).padStart(5)} ${f}`);
}
