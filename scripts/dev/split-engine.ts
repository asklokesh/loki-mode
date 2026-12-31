// Splits the five largest engine10 files into sibling modules, moving whole top-level declarations found by name.
// New file because no existing script owns moving source declarations.
//
//   bun scripts/dev/split-engine.ts               plan, verify, then write (writes nothing if a check fails,
//                                                 or if loki-ts/src/engine10 has uncommitted changes)
//   bun scripts/dev/split-engine.ts --check [ref] verify only, against ref (default HEAD): the files on disk if
//                                                 already split, else the split planned in memory. Once the
//                                                 split is committed, ref must be a commit from before it.
//
// Needs loki-ts/node_modules. Each old file keeps its import path and re-exports what moved.
import ts from "../../loki-ts/node_modules/typescript/lib/typescript.js";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

// Source file -> module -> the declarations it takes. "keep" stays in the old file.
const HOMES: Record<string, Record<string, string>> = {
  "supervisor.ts": {
    keep: "START_LINE slackEvent VERDICTS BACKSTOP_NOT_PROVEN HANG_NOT_PROVEN HANG_SEALED_NOTE BACKSTOP_SEALED_NOTE backstopSealOn BACKSTOP_SEAL_MAX_MS BACKSTOP_SEAL_MIN_MS BACKSTOP_SEAL_MARGIN_S TAMPER_NOT_PROVEN PrOutcome PrStep StatusStep SupervisorOptions SupervisorResult applyCapEnv runSupervisor goOnHere resumeMain main runIsolated noWorktreeWhy madeThisRepo",
    supervisor_log: "SUPERVISOR_ONLY SESSION_EXITS isRev nonNegNum dataOk SupervisorLog",
    supervisor_watch: "watchdogSilentS silenceWatch descendantNames",
    supervisor_deep: "deepPostArgv spawnDeep",
    supervisor_road: "ISSUE_RE isIssueTask WORDS_FLAG workRoad roadReason runRoad",
    supervisor_isolation: "ISOLATION_DEFAULT ISOLATION_ENV ISOLATED_ENV IsolationChoice isolationMode readyTier builtTier containerByDefault setBoundary fitBoundary settleIsolation settleAgent",
    supervisor_worktree: "placeSpec runInManaged",
    supervisor_end: "sayReplaced quoteOf sayEnd heldPr liveView runSummaryCost",
  },
  "stages/seal.ts": {
    keep: "EXCLUDE_LOKI SealEvaluation SealReview rereadTouchesChange REREAD_SEEN rereadOnce settleUnrun evaluateSeal sealStage stage",
    seal_shared: "str strs sha256 EXTERNAL_MODEL_LABEL EXTERNAL_DIFF_NOT_ISOLATED EXTERNAL_NO_WALL externalRun g git",
    seal_commit: "receiptRel gitErrorLine HOOK_REFUSED refusedRef refusedText refusalKey hookBypassNote typedSubject REGEN_GUARD_MAX REGEN_GUARD_MS targetedBreak pinnedUpdatesOf pinnedUpdatesBlock commitStage",
    seal_receipt: "maskRows maskOwnProof maskProof receiptTail receiptSha256 maskedLine scanWhy scanRules checksOf renderReceiptMd",
    seal_symbols: "codeFilesOf codeSymbols OtherCode otherCode changeFacts CALLER_SCAN CALLER_MAX_BYTES symbolGaps",
    seal_base_runs: "proofSupport supportProof proofProjectApiOn baseProofRunner addedStubs lookRuns failBeforeWords linesRunBy OwnTests HELD_WHY MEASURED_CASES failThenPass sharedTestSide testsOf plain OLD_TESTS DirectChecks ChangeSearch DiscoverTests safeTestPath sameCase nodeFailures directChecks plainNode measuredOutside failuresAt checkOnHead reached cargoComparison oldTests CHANGE_TESTS previousTests unconfirmedEdits changeChecks shownByRound",
    seal_label: "SYSTEM_INTERP SYSTEM_INTERP_SUFFIX SYSTEM_PROVIDES_SUFFIX SIGNING_UNAVAILABLE AGENT_ONLY_REASON WALL_GREEN_ON_BASE_REASON unmetText sameLine markDisputed reviewFindings sealReuse reusedReview LEAN_NO_SYMBOL LEAN_PROVED_LEAD NO_FAIL_THEN_PASS ownForRows PROSE_FILE NOT_PROSE textOnlyChange proverWroteProof UNEXERCISED_PUBLIC wallGreenOnBaseOf sealOnlyPass TIME_RAN_OUT_NOTE secretPushRefusal secretPushLine unattributedRed measuredLabelsOn rawChecks measuredConflictOf CLAIM_NOT_MEASURED CLAIM_REFUTED alreadyDoneClaimed alreadyDoneShown CALLED valuesIn otherValues alreadyRealLines alreadyLinesMet alreadyDoneNotShownNote alreadyLinesNote planStop thereStop claimOpen thereRows unshown thereNotes verdictOf unrunnableCandidates unrunnableLifted runPickedChoice openDecisionNotes carriedDecisions targetProofOf priorCase soleCheck installText reviewCause verifyCause notRunCause sessionCaps LEVEL_RANK followMerged",
  },
  "stages/implement.ts": {
    keep: "checksOnly sealExistingThin outsideProof outsideLate implementStage withMergeTask TASK_LEAD stage phaseOfIteration implementSplitOf",
    implement_review: "gapOnce findingKey carriedFinding questionSentence splitDisagreements QUESTION_HOLD_LEAD reviewUsd discardRead readerFor needsLineCheck followMax reviewExtraRounds mayHandBack ReviewRead readOf needsClosingRead addDisclosed",
    implement_handback: "combinedHandBack handBackBody THIN_FIX_LINE HAND_BACK_RUNS_LINE handBackRuns HANDBACK_PROOF_CLAUSE thinHandBack linesNotShown thinFailingText entryChecks regressedChecks flickerChecks selfSaid steadyChecks selfSaidText checkWrongLines",
    implement_brief: "statedLineCount knownFiles UNTRUSTED_INPUT_RULE briefCtx FOLD_PLAN_INSTRUCTION REPRO_LINE standardsBriefFor productRunSaid buildImplementBrief ATTEMPT_BRIEF_FILE savedImplementBrief",
    implement_tree: "ReadOnlyFile impactedTests restoreReadOnly treeIsEmpty applyExternalPatch attemptDeps TURN_MAX_CHECKS patchCheckRefs reviewTurnGuard",
    implement_thin: "ThinProofDeps ThinProofResult EarlyReviewDeps reviewBesideProofOn earlyReadUsable sameTreeAsMeasured passedWhole thinNotRun measureProof readersHeld thinProof ownBase holdsProduct outsideDue",
  },
  "stages/pr.ts": {
    keep: "PrContext PrOptions TITLE_MAX TITLE_HEAD titleHead failedLabel prTitle PR_LABELS OLD_LABELS lokiLabelFor applyLokiLabel isWaiting receiptStatusOf publishResult prScopeGate prMergeGate commitsSince runPr stage",
    pr_push: "resolvePrAuthor DEFAULT_PUSH_SH isPrUrl otherHost SHA_RE lastNonEmptyLine toPushShellArgs prChildTimeoutMs spawnBounded failReason pushEnv PUBLISH_FILE writePublishRecord PushPrResult publishClassOf runPushPr OTHER_HOST_SYNC HOST_ENV_KEYS hostEnv pushViaHost PushLedger ledgerBase runPushOnly findPr runPushPrLedgered runReceiptStatusLedgered PushScan scanBeforePush pushScanNoteLine runScannedPushPr runPrReady refreshPr runReceiptStatus",
    pr_sections: "issueLink partLink RunState heldHead stateHead decidedSection acceptanceHead reviewFindingsSection driftSection numberLines resultBody",
  },
  "proof_rerun.ts": {
    keep: "rerunProof RESULT_LOG runOwned SETUP_CHECK_S SETUP_TAIL_CHARS runSetupScript noOwnProofNotes proofFacts recordedBase",
    proof_asks: "titleAcceptanceOn NOT_CHECKABLE_MARK promiseLines fallbackLines labelAsks proverAsks",
    proof_tree: "worktreeTree UNUSED_EXT UNUSED_TEST UNUSED_ENTRY UNUSED_DIR unusedNewFiles unusedNewFileNote unmetBrief",
    proof_kit: "PROOF_SCRIPT SETUP_FILE SETUP_FIX_FILE HANDED PROOF_HELPER ACCEPTANCE_FILE PLAIN_OUT PROOF_HELPER_SH writeProofKit PROBE_SCRIPT MAX_SCRIPT_BYTES TAIL_CHARS proofRerunS proofLoopMax proofRerunOn RERUN_CACHE KEPT_V scriptSha rowsText BASE_CACHE DEPS_COPY_MS testKey",
    proof_text: "gitOut LIT EXAMPLE_LINE Example exampleOf statedCalls asksExample holdsCall noShellComments TEST_RUN noCommentLines",
    proof_steps: "ComparisonRun ProofCheck checkKey proofLines ItemTally notRunLines Measure measureLines notRunReason tallyProof RanCommand recordedInvocation ranCommands RUNNERS afterWhat httpStep SKIP SHELLS READERS StepKind INERT_ALWAYS INERT_TEST FILE_TEST inertWords leadWords fnStepsOn ScriptFunctions shellRead opaqueScript scriptFunctions stepFunction functionKind functionNames functionTexts functionBodies stepKind realStep checkCmd moreLines saysPassed dependencySnapshot passedAssertions standaloneAssertion ranAsserted StepStart StartFacts packageExecutor runnerAt whyNoStart runBegan proofChecks ProofTestRun WHOLE_FLAG PARTLY_RUN shellSegments PASSES_ON SHELL_WORD ranTestFile proofTestRuns RAN_RECORD SET_VAR",
    proof_label: "keepsWorkingAsk ProofBase compareWithBase provesNothing provesNothingReason baseFacts PROVES_NOTHING_FIX unmeasured ownProofOn STEP_START_RE stepStartFailure OWN_SHELL_NOT_FOUND checkCouldNotRun SERVICE_NOT_STARTED notRunNames notRunBrief stepNamesFile codeArgs StandInEnd StepJudge threeRuns failsWithoutChange itemSplit namesAddedPath lineDependsOnAdded rowBasis issueRowBasis OwnProof matchingChecks WithoutOutcome WithoutCheck comparisonWitnesses withoutOutcomes withoutWhy ownProofOf codeSpanNames displayLiterals blankLiterals LOKI_LINE WORDS capitalNames outsideNames ownCodeNamesOn calledInBackticks backtickOnly ownCodeNames ownCodeCandidate allowsAlternative outsideHold BASE_MEMO EDGE wholeWord wordsOf productWords Placed namesToHold unplacedProducts GENERAL_CLIENT packageFor usedAtBase CODE_SIDE SENDS SETTING changeSendsOut outsideFacts treeChanged checkTexts NAMED_TEST_CAP SPEC_EXAMPLE_CHECK bindsExample exampleUnasked ruleStatus needNumbers",
    proof_run: "PROOF_RUN_FILES KEEP_FILES KEEP_FILE_BYTES KEEP_TOTAL_BYTES KEEP_SCAN keepRunFiles MASKED_NOTE maskScript reusePriorProof PROVER_RECORD proverShaIn noteProverScript reusedProofDidNotStart keepProofScript proofScriptRefusal ProofRerun maskKept plain runProofScript saveRerun cachedRerun",
    proof_served: "proofVars serviceVars ENV_READ OPENS_PG OTHER_ADDRESS serviceNames ranNoTest NOT_HERE settleCheck UnrunTest runServed NO_TABLES Migrate MIGRATE_SCRIPTS DB_NAME OWN_HOST ownAddress migrateCommand runWithTables servedLikeCheck testFileResult",
    proof_base: "discardRepairMeasurements proofBaseOn proofBaseCapOn depDirs baseKey runOnBase keepBase gaugeProof proofOnBase",
    proof_outside: "Outside beyondByText newInput askedNames leftAsWas callsName strictJs changedLines enteredBy Saw NearEnd nearMiss unenteredOf INSTRUCTION requiredClauses InputCheck inputChecks Effect BoundaryCheck requestedEffects effectObligations requestedAlternative preservesExport forwardedModule outsideOf",
    proof_change: "proofWithoutChange outsideGaps suiteNotices",
    proof_judge: "CallLine ProductCall CallResult Json Term Rule Twin TellingCall TellingCalls AskableCall ReaderAnswer AskedCall ValueStep ValueSteps CopyRun Once namesOf unfold Recorded recordOf judgedCalls typeOf inexact same termOf holds startFailed readOut limitsIn obeys isObject onlyKeys readTerm readRule callKey",
    proof_value: "quoted inFolder probed enteredByCall Probing probeCopies NO_HEAD CORE tellingCalls runCalls withoutComments askable stepName together valueSteps VALUE_HEAD VALUE_TAIL VALUE_NEXT VALUE_END valueLine valueParts withValueSteps",
  },
};

const ROOT = resolve(import.meta.dir, "../..");
const ENGINE = join(ROOT, "loki-ts/src/engine10");
const MARK = "// Split out of ";
const problems: string[] = [];
const fail = (m: string): void => { problems.push(m); };

interface Stmt { node: ts.Statement; names: string[]; chunk: string; at: number /* offset of the node inside chunk */ }
interface Parsed { sf: ts.SourceFile; tc: ts.TypeChecker; stmts: Stmt[]; tail: string }
interface Imp { spec: string; kind: "default" | "namespace" | "named"; local: string; text: string; typeOnly: boolean }

function declNames(s: ts.Statement): ts.Identifier[] {
  const ofName = (n: ts.BindingName): ts.Identifier[] => ts.isIdentifier(n) ? [n]
    : (n.elements as ts.NodeArray<ts.ArrayBindingElement>).flatMap((e) => ts.isBindingElement(e) ? ofName(e.name) : []);
  if (ts.isVariableStatement(s)) return s.declarationList.declarations.flatMap((d) => ofName(d.name));
  if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) return [s.name];
  return [];
}

// One file, one program: symbols resolve inside the file, imported names resolve to their import binding.
function parse(path: string, text: string): Parsed {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true);
  const host: ts.CompilerHost = {
    getSourceFile: (f) => (f === path ? sf : undefined), getDefaultLibFileName: () => "lib.d.ts", writeFile: () => {},
    getCurrentDirectory: () => ROOT, getCanonicalFileName: (f) => f, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    fileExists: (f) => f === path, readFile: (f) => (f === path ? text : undefined),
  };
  const tc = ts.createProgram([path], { noResolve: true, noLib: true, target: ts.ScriptTarget.ESNext }, host).getTypeChecker();
  let prev = 0;
  const stmts = sf.statements.map((node): Stmt => {
    // A chunk is the statement with its leading comments and the comment on its own last line.
    const end = ts.getTrailingCommentRanges(text, node.end)?.at(-1)?.end ?? node.end;
    const raw = text.slice(prev, end), lead = raw.length - raw.replace(/^\s*\n/, "").length;
    const st = { node, names: declNames(node).map((n) => n.text), chunk: raw.slice(lead), at: node.getStart(sf) - prev - lead };
    prev = end;
    return st;
  });
  return { sf, tc, stmts, tail: text.slice(prev).trim() };
}

const isExported = (s: ts.Statement): boolean => ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const isTypeDecl = (s: ts.Statement): boolean => ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s);

// Every identifier under a node that resolves to a binding, with whether it is a type position and whether it is assigned.
function references(p: Parsed, root: ts.Node, visit: (sym: ts.Symbol, type: boolean, assigned: boolean, loadTime: boolean) => void): void {
  const walk = (x: ts.Node, type: boolean, loadTime: boolean): void => {
    if (ts.isTypeNode(x) && !ts.isExpressionWithTypeArguments(x)) type = true;
    if (ts.isInterfaceDeclaration(x) || ts.isTypeAliasDeclaration(x)) type = true;
    if (ts.isFunctionLike(x) && !ts.isCallExpression(x.parent)) loadTime = false;
    if (ts.isIdentifier(x)) {
      const up = x.parent;
      let sym = ts.isShorthandPropertyAssignment(up) && up.name === x ? p.tc.getShorthandAssignmentValueSymbol(up) : p.tc.getSymbolAtLocation(x);
      if (ts.isExportSpecifier(up)) sym = p.tc.getExportSpecifierLocalTargetSymbol(up);
      const assigned = (ts.isBinaryExpression(up) && up.left === x && up.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && up.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
        || ((ts.isPrefixUnaryExpression(up) || ts.isPostfixUnaryExpression(up)) && (up.operator === ts.SyntaxKind.PlusPlusToken || up.operator === ts.SyntaxKind.MinusMinusToken));
      if (sym) visit(sym, type, assigned, loadTime && !type);
    }
    ts.forEachChild(x, (c) => walk(c, type, loadTime));
  };
  walk(root, false, true);
}

// The import and export-from specifiers that survive compilation, in order.
const specCache = new Map<string, string[]>();
function runtimeSpecs(text: string): string[] {
  let got = specCache.get(text);
  if (got) return got;
  const out = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, isolatedModules: true } }).outputText;
  got = ts.createSourceFile("o.js", out, ts.ScriptTarget.ESNext).statements.flatMap((s) =>
    (ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) && s.moduleSpecifier ? [(s.moduleSpecifier as ts.StringLiteral).text] : []);
  specCache.set(text, got);
  return got;
}

function importBindings(p: Parsed): Map<ts.Symbol, Imp> {
  const out = new Map<ts.Symbol, Imp>();
  for (const { node: s } of p.stmts) {
    if (!ts.isImportDeclaration(s) || !s.importClause) continue;
    const spec = (s.moduleSpecifier as ts.StringLiteral).text, c = s.importClause;
    const add = (name: ts.Identifier, kind: Imp["kind"], text: string, typeOnly: boolean): void => {
      out.set(p.tc.getSymbolAtLocation(name)!, { spec, kind, local: name.text, text, typeOnly });
    };
    if (c.name) add(c.name, "default", c.name.text, c.isTypeOnly);
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) add(c.namedBindings.name, "namespace", c.namedBindings.name.text, c.isTypeOnly);
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) {
      add(e.name, "named", e.propertyName ? `${e.propertyName.text} as ${e.name.text}` : e.name.text, c.isTypeOnly || e.isTypeOnly);
    }
  }
  return out;
}

function importLines(wanted: { imp: Imp; type: boolean }[]): string[] {
  const bySpec = new Map<string, Map<string, { imp: Imp; type: boolean }>>();
  for (const w of wanted) {
    const m = bySpec.get(w.imp.spec) ?? new Map<string, { imp: Imp; type: boolean }>();
    const old = m.get(w.imp.local);
    m.set(w.imp.local, { imp: w.imp, type: w.type && (old?.type ?? true) });
    bySpec.set(w.imp.spec, m);
  }
  const lines: string[] = [];
  for (const [spec, m] of bySpec) {
    const all = [...m.values()], from = `from ${JSON.stringify(spec)};`;
    for (const w of all.filter((w) => w.imp.kind !== "named")) {
      lines.push(`import ${w.type ? "type " : ""}${w.imp.kind === "namespace" ? "* as " : ""}${w.imp.local} ${from}`);
    }
    const named = all.filter((w) => w.imp.kind === "named");
    if (!named.length) continue;
    const onlyTypes = named.every((w) => w.type);
    lines.push(`import ${onlyTypes ? "type " : ""}{ ${named.map((w) => (w.type && !onlyTypes ? "type " : "") + w.imp.text).join(", ")} } ${from}`);
  }
  return lines;
}

const withExport = (s: Stmt, need: boolean): string =>
  need && !isExported(s.node) ? `${s.chunk.slice(0, s.at)}export ${s.chunk.slice(s.at)}` : s.chunk;

// Returns path -> new content for one source file: the old file first, then its new modules.
function split(file: string, mods: Record<string, string>, text: string): Map<string, string> {
  const path = join(ENGINE, file), p = parse(path, text), out = new Map<string, string>();
  const modPath = (m: string): string => (m === "keep" ? path : join(dirname(path), `${m}.ts`));
  const sib = (m: string): string => `./${relative(dirname(path), modPath(m))}`;

  const home = new Map<string, string>();
  for (const [m, names] of Object.entries(mods)) for (const n of names.split(" ")) {
    if (home.has(n)) fail(`${file}: ${n} is listed twice`);
    home.set(n, m);
  }
  const owner = new Map<ts.Symbol, { mod: string; name: string; stmt: Stmt }>();
  const modOf = new Map<Stmt, string>(), present = new Set<string>(), others: Stmt[] = [];
  for (const s of p.stmts) {
    if (ts.isImportDeclaration(s.node) || ts.isExportDeclaration(s.node)) continue;
    if (!s.names.length) { others.push(s); continue; }
    const at = new Set<string>();
    for (const id of declNames(s.node)) {
      present.add(id.text);
      const m = home.get(id.text);
      if (!m) { fail(`${file}: ${id.text} is new and has no home. Add it to HOMES.`); continue; }
      at.add(m);
      owner.set(p.tc.getSymbolAtLocation(id)!, { mod: m, name: id.text, stmt: s });
    }
    if (at.size > 1) fail(`${file}: one statement declares ${s.names.join(", ")} but HOMES puts them in different modules`);
    modOf.set(s, [...at][0] ?? "keep");
  }
  for (const n of home.keys()) if (!present.has(n)) fail(`${file}: ${n} is listed in HOMES and is missing from the file`);
  // A statement that declares nothing (a wrap applied to an exported object) goes with the first declaration it names.
  for (const s of others) {
    let m: string | undefined;
    references(p, s.node, (sym) => { m ??= owner.get(sym)?.mod; });
    if (!m) fail(`${file}: a statement with no declaration names nothing local: ${s.chunk.slice(0, 80)}`);
    modOf.set(s, m ?? "keep");
  }
  if (problems.length) return out;

  const imports = importBindings(p);
  const wanted = new Map<string, { imp: Imp; type: boolean }[]>(), exported = new Set<ts.Symbol>();
  for (const m of Object.keys(mods)) wanted.set(m, []);
  const use = (from: string, root: ts.Node): void => references(p, root, (sym, type, assigned) => {
    const imp = imports.get(sym);
    if (imp) { wanted.get(from)!.push({ imp, type: type || imp.typeOnly }); return; }
    const d = owner.get(sym);
    if (!d || d.mod === from) return;
    if (assigned) fail(`${file}: ${from} assigns ${d.name}, which lives in ${d.mod}. Shared state must stay in one module.`);
    const asType = type || isTypeDecl(d.stmt.node);
    if (d.mod === "keep" && !asType) fail(`${file}: ${from} needs ${d.name} from the old file, which would be an import cycle`);
    exported.add(sym);
    wanted.get(from)!.push({ type: asType, imp: { spec: sib(d.mod), kind: "named", local: d.name, text: d.name, typeOnly: asType } });
  });
  for (const [s, m] of modOf) use(m, s.node);
  for (const s of p.stmts) if (ts.isExportDeclaration(s.node) && !s.node.moduleSpecifier) use("keep", s.node);

  const isShared = (s: Stmt): boolean => declNames(s.node).some((id) => exported.has(p.tc.getSymbolAtLocation(id)!));
  for (const m of Object.keys(mods)) {
    if (m === "keep") continue;
    const body = p.stmts.filter((s) => modOf.get(s) === m).map((s) => withExport(s, isShared(s)));
    out.set(modPath(m), [`${MARK}${file} by scripts/dev/split-engine.ts.`, ...importLines(wanted.get(m)!), "", body.join("\n\n"), ""].join("\n"));
  }

  // The old file first imports every runtime dependency it had, in its old order, so modules still load in that order.
  const runtime = new Set(runtimeSpecs(text)), done = new Set<string>(), head: string[] = [], rest: string[] = [];
  for (const s of p.stmts) {
    const n = s.node;
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) {
      const spec = (n.moduleSpecifier as ts.StringLiteral).text;
      for (const r of ts.getLeadingCommentRanges(s.chunk, 0) ?? []) head.push(s.chunk.slice(r.pos, r.end));
      for (const r of ts.getTrailingCommentRanges(p.sf.text, n.end) ?? []) head.push(p.sf.text.slice(r.pos, r.end));
      if (runtime.has(spec) && !done.has(spec)) { head.push(`import ${JSON.stringify(spec)};`); done.add(spec); }
      if (ts.isExportDeclaration(n)) rest.push(n.getText(p.sf));
    } else if (ts.isExportDeclaration(n)) rest.push(s.chunk);
    else if (modOf.get(s) === "keep") rest.push(withExport(s, isShared(s)));
  }
  const again: string[] = [];
  for (const m of Object.keys(mods)) {
    if (m === "keep") continue;
    const moved = p.stmts.filter((s) => modOf.get(s) === m && s.names.length && isExported(s.node));
    const values = moved.filter((s) => !isTypeDecl(s.node)).flatMap((s) => s.names);
    const types = moved.filter((s) => isTypeDecl(s.node)).flatMap((s) => s.names);
    if (values.length) again.push(`export { ${values.join(", ")} } from "${sib(m)}";`);
    if (types.length) again.push(`export type { ${types.join(", ")} } from "${sib(m)}";`);
  }
  out.set(path, [...head, ...importLines(wanted.get("keep")!), ...again, "", rest.join("\n\n"), p.tail, ""].join("\n"));
  return new Map([[path, out.get(path)!], ...out]);
}

// ---- checks ----

type Files = Map<string, string>;
const reader = (over: Files) => (f: string): string | null => over.get(f) ?? (existsSync(f) && f.endsWith(".ts") ? readFileSync(f, "utf8") : null);

function graph(over: Files, seeds: string[]): Map<string, string[]> {
  const read = reader(over), g = new Map<string, string[]>(), todo = [...seeds];
  while (todo.length) {
    const f = todo.pop()!;
    if (g.has(f)) continue;
    const deps = runtimeSpecs(read(f) ?? "").filter((s) => s.startsWith(".")).map((s) => resolve(dirname(f), s)).filter((d) => read(d) !== null);
    g.set(f, deps);
    todo.push(...deps);
  }
  return g;
}

// ES module evaluation order from one entry: depth first, dependencies in source order.
function evalOrder(g: Map<string, string[]>, entry: string, keep: Map<string, string[]>): string {
  const seen = new Set<string>(), order: string[] = [];
  const go = (f: string): void => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const d of g.get(f) ?? []) go(d);
    if (keep.has(f)) order.push(f);
  };
  go(entry);
  return order.join("\n");
}

function cycleOf(g: Map<string, string[]>): Map<string, number> {
  const idx = new Map<string, number>(), low = new Map<string, number>(), stack: string[] = [], on = new Set<string>(), comp = new Map<string, number>();
  let i = 0, c = 0;
  const visit = (v: string): void => {
    idx.set(v, i); low.set(v, i++); stack.push(v); on.add(v);
    for (const w of g.get(v) ?? []) {
      if (!idx.has(w)) { visit(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) !== idx.get(v)) return;
    let w: string;
    do { w = stack.pop()!; on.delete(w); comp.set(w, c); } while (w !== v);
    c++;
  };
  for (const v of g.keys()) if (!idx.has(v)) visit(v);
  return comp;
}

// Declarations of a set of files: text with comments, the export keyword left out.
function declarations(files: Files): string[] {
  const out: string[] = [];
  for (const [path, text] of files) for (const s of parse(path, text).stmts) {
    if (ts.isImportDeclaration(s.node) || ts.isExportDeclaration(s.node)) continue;
    const body = s.chunk.slice(s.at).replace(/^export /, "");
    const lead = s.chunk.slice(0, s.at).split("\n").filter((l) => !l.startsWith(MARK)).join("\n");
    out.push(`${s.names.join(",") || "(statement)"}\u0000${(lead + body).trim()}`);
  }
  return out.sort();
}

function publicNames(path: string, text: string): string {
  const out: string[] = [];
  for (const { node: n, names } of parse(path, text).stmts) {
    if (ts.isExportDeclaration(n)) {
      const els = n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements : undefined;
      if (!els) out.push(`* ${n.getText()}`);
      else for (const e of els) out.push(e.name.text);
    } else if (isExported(n)) out.push(...names);
  }
  return out.sort().join(" ");
}

function check(before: Files, after: Files): string[] {
  const report: string[] = [], a = declarations(before), b = declarations(after);
  const count = (l: string[]): Map<string, number> => l.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(a), cb = count(b);
  for (const k of new Set([...a, ...b])) if (ca.get(k) !== cb.get(k)) fail(`declaration differs (${ca.get(k) ?? 0} before, ${cb.get(k) ?? 0} after): ${k.split("\u0000")[0]}`);
  report.push(`declarations: ${a.length} before, ${b.length} after`);
  for (const [path, text] of before) {
    const now = after.get(path);
    if (now === undefined || publicNames(path, text) !== publicNames(path, now)) fail(`exports differ: ${relative(ROOT, path)}`);
  }
  report.push(`exports of the ${before.size} old files compared`);

  const gb = graph(before, [...before.keys(), join(ROOT, "loki-ts/src/cli.ts")]);
  const ga = graph(after, [...gb.keys()]);
  for (const entry of gb.keys()) if (evalOrder(gb, entry, gb) !== evalOrder(ga, entry, gb)) fail(`load order changes when ${relative(ROOT, entry)} is imported first`);
  report.push(`load order compared from ${gb.size} entry modules`);

  const sb = cycleOf(gb), sa = cycleOf(ga), files = [...gb.keys()];
  const partition = (c: Map<string, number>): string => {
    const m = new Map<number, string[]>();
    for (const f of files) m.set(c.get(f)!, [...(m.get(c.get(f)!) ?? []), f]);
    return [...m.values()].filter((v) => v.length > 1).map((v) => v.sort().join(" ")).sort().join("\n");
  };
  if (partition(sb) !== partition(sa)) fail("the import cycles among existing modules changed");
  const parts = [...after.keys()].filter((f) => !before.has(f));
  const only = new Map([...after.keys()].map((f) => [f, (ga.get(f) ?? []).filter((d) => after.has(d))]));
  for (const [group, mods] of Object.entries(HOMES)) {
    const own = new Set(Object.keys(mods).map((m) => (m === "keep" ? join(ENGINE, group) : join(ENGINE, dirname(group), `${m}.ts`))));
    const sub = new Map([...own].filter((f) => after.has(f)).map((f) => [f, only.get(f)!.filter((d) => own.has(d))]));
    if (new Set(cycleOf(sub).values()).size !== sub.size) fail(`${group}: its new modules import each other in a cycle`);
  }
  const sizes = new Map<number, number>();
  for (const n of sa.values()) sizes.set(n, (sizes.get(n) ?? 0) + 1);
  const inside: string[] = [];
  for (const part of parts) {
    if ((sizes.get(sa.get(part)!) ?? 0) < 2) continue;
    inside.push(relative(ENGINE, part));
    const p = parse(part, after.get(part)!), imports = importBindings(p);
    for (const s of p.stmts) references(p, s.node, (sym, _t, _a, loadTime) => {
      const imp = imports.get(sym);
      if (!loadTime || !imp || !imp.spec.startsWith(".") || ts.isImportDeclaration(s.node)) return;
      if (sa.get(resolve(dirname(part), imp.spec)) === sa.get(part)) fail(`${relative(ENGINE, part)}: ${s.names[0]} reads ${imp.local} while loading, inside an import cycle`);
    });
  }
  report.push(`new import cycles: none beyond those found above; new modules inside the existing cycle: ${inside.join(", ") || "none"}`);
  return report;
}

// Test lines that read an old file as text and quote something that moved out of it. A guess from the quoted strings.
function textReaders(before: Files, after: Files): string[] {
  const dir = join(ROOT, "tests/min"), out = new Set<string>();
  for (const name of readdirSync(dir).filter((f) => /\.(sh|ts)$/.test(f))) {
    const lines = readFileSync(join(dir, name), "utf8").split("\n");
    for (const [path, old] of before) {
      const rel = relative(ENGINE, path);
      lines.forEach((line, i) => {
        const named = line.includes(`engine10/${rel}`) || (rel === "stages/seal.ts" && line.includes("$SEALJ")) || (rel === "supervisor.ts" && line.includes('"$SUP"'));
        if (!named || (/await import\(/.test(line) && !/readFile/.test(line))) return;
        const near = lines.slice(Math.max(0, i - 3), i + 12).join("\n").replace(/'"'"'/g, "'");
        for (const m of near.matchAll(/'([^'\n]{10,})'|"((?:\\.|[^"\\\n]){10,})"/g)) {
          const q = (m[1] ?? m[2])!;
          const lit = [q, q.replace(/\\([[\].*$^(){}|?+"/`])/g, "$1")].find((c) => old.includes(c));
          if (lit && !after.get(path)!.includes(lit)) out.add(`tests/min/${name}:${i + 1} (${rel}): ${lit.slice(0, 60)}`);
        }
      });
    }
  }
  return [...out];
}

// Test lines that assert text is absent from an old file, by its path or a variable holding it or its text. After
// the split they scan only what stayed, so they pass on text that moved. A guess from the shape of the line.
function absenceGuards(olds: string[]): string[] {
  const dir = join(ROOT, "tests/min"), out: string[] = [];
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const quoted = `(?:'[^']*'|"(?:\\\\.|[^"\\\\])*")`;
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(sh|ts)$/.test(f)).sort()) {
    const vars = new Map<string, string>();
    readFileSync(join(dir, name), "utf8").split("\n").forEach((line, i) => {
      for (const v of vars.keys()) if (new RegExp(`(?:^\\s*|\\b(?:const|let|var)\\s+)${v}=|\\b(?:const|let|var)\\s+${v}\\s*=`).test(line)) vars.delete(v);
      for (const rel of olds) {
        const set = new RegExp(`\\b([A-Za-z_]\\w*)\\s*=\\s*(?:[\\w.]*(?:readFileSync|rf|read)\\(\\s*(?:join\\(\\w+,\\s*)?)?[^;,=]*?engine10/${esc(rel)}\\b`, "g");
        for (const m of line.matchAll(set)) vars.set(m[1]!, rel);
      }
      for (const rel of olds) {
        const held = [...vars].filter(([, r]) => r === rel).map(([v]) => v);
        const path = `engine10/${esc(rel)}\\b`;
        const file = [`["']?[^\\s"']*${path}["']?`, ...held.map((v) => `"?\\$\\{?${v}\\b\\}?"?`)].join("|");
        const grep = `\\b[ef]?grep\\s+(?:-\\S+\\s+)*${quoted}\\s+(?:${file})`;
        const shapes = [`!\\s*${grep}`, `${grep}\\s*&&\\s*bad\\b`, `\\bgrep\\s+-[A-Za-z]*n[A-Za-z]*\\s+${quoted}[^;|]*\\s(?:[\\w./]*/)?${esc(rel)}\\b`,
          `!\\s*(?:[\\w.]*(?:readFileSync|rf|read)\\([^;&|]*${path}[^;&|]*?\\.includes\\(`, ...held.map((v) => `!\\s*${v}\\.includes\\(`)];
        if (shapes.some((x) => new RegExp(x).test(line))) out.push(`tests/min/${name}:${i + 1} (${rel})`);
      }
    });
  }
  return out;
}

// ---- main ----

const args = process.argv.slice(2);
const checking = args[0] === "--check";
if (args.length && !checking) { console.error("usage: bun scripts/dev/split-engine.ts [--check [ref]]"); process.exit(2); }
const stop = (): void => {
  if (!problems.length) return;
  console.error(`split-engine stopped, nothing written:\n  ${problems.join("\n  ")}`);
  process.exit(1);
};
const fromRef = (path: string): string => execFileSync("git", ["-C", ROOT, "show", `${args[1] ?? "HEAD"}:${relative(ROOT, path)}`], { encoding: "utf8", maxBuffer: 1 << 26 });

if (!checking && execFileSync("git", ["-C", ROOT, "status", "--porcelain", "--", "loki-ts/src/engine10"], { encoding: "utf8" }).trim()) fail("loki-ts/src/engine10 has uncommitted changes; commit or stash them first");
stop();

const targets = Object.entries(HOMES).flatMap(([f, mods]) => Object.keys(mods).filter((m) => m !== "keep").map((m) => join(ENGINE, dirname(f), `${m}.ts`)));
const applied = targets.filter((t) => existsSync(t));
if (applied.length && !checking) fail(`already split, or a name is taken: ${applied.map((t) => relative(ROOT, t)).join(", ")}`);
if (applied.length && applied.length !== targets.length) fail(`only ${applied.length} of ${targets.length} new modules exist`);
stop();

const before: Files = new Map(), after: Files = new Map();
for (const [file, mods] of Object.entries(HOMES)) {
  const path = join(ENGINE, file);
  if (!checking && !existsSync(path)) { fail(`${file} is missing`); continue; }
  before.set(path, checking ? fromRef(path) : readFileSync(path, "utf8"));
  if (applied.length) {
    for (const m of Object.keys(mods)) {
      const at = m === "keep" ? path : join(ENGINE, dirname(file), `${m}.ts`);
      after.set(at, readFileSync(at, "utf8"));
    }
  } else for (const [p, t] of split(file, mods, before.get(path)!)) after.set(p, t);
}
stop();
const report = check(before, after);
stop();
for (const line of report) console.log(line);
for (const [path, text] of after) console.log(`${String(text.split("\n").length - 1).padStart(6)}  ${relative(ENGINE, path)}`);
const readers = textReaders(before, after);
if (readers.length) console.log(`test lines that read an old file as text and may need the new path:\n  ${readers.join("\n  ")}`);
const guards = absenceGuards(Object.keys(HOMES));
if (guards.length) console.log(`test lines that assert text is absent from an old file; widen them to the new modules in the change that applies the split:\n  ${guards.join("\n  ")}`);
if (!checking) {
  for (const [path, text] of after) writeFileSync(path, text);
  console.log(`wrote ${after.size} files. Next: cd loki-ts && bun run typecheck`);
}
