// loki improve: who is responsible for one run that ended below VERIFIED, step by step, with the record each answer was read from.
// New file: no module owns responsibility for a failed run; closure.ts owns hold classes and is a label file that must not be edited.
// Pure: reads only the events and the receipt it is given. It never changes a label, a check or a verdict, and never reads a clock,
// a setting, a file or the network. Every rule calls the existing reader of its record (output.ts, events.ts, funnel.ts, closure.ts).
import { createHash } from "node:crypto";
import { failureClasses, openItems, V2_NO_RECORD } from "../engine10/closure.ts";
import { conflictReasonOf } from "../engine10/events.ts";
import { HOLD_LABELS } from "../engine10/hold_labels.ts";
import { currentAttempt, usageLimitOfRun } from "../engine10/output.ts";
import type { EventEnvelope } from "../engine10/types.ts";
import { isBlockingFail } from "../util/failure_memory.ts";
import { blockerOf } from "../util/funnel.ts";
import { redactSecrets } from "../util/redact.ts";

export type BlameLayer = "model" | "harness" | "tool" | "environment" | "routing" | "task" | "unknown";
export type Confidence = "recorded" | "mapped" | "wording";
export const BLAME_RULES_V = 1;
export interface EvidenceRef {
  source: "event" | "receipt";
  seq: number | null;      // event: its seq. receipt: null
  type: string | null;     // event: its type. receipt: null
  field: string;           // path that was read: "data.reason", "checks[3].owner", "not_proven[2]"
  value: string;           // the value read, secrets redacted (util/redact.ts redactSecrets), cut to 200 characters
}
export interface StepBlame {
  step: string;            // "intake", "implement", "verify", "fix round 2", "seal", "run"
  stage: string | null;    // engine stage name; null for a run-level record
  seq: number | null;      // seq of the first evidence event; null when the evidence is on the receipt only
  layer: BlameLayer;
  cause: string;           // stable key with no run-specific text; the grouping key
  subject: string | null;  // the one thing it is about (a check name, a stop code), redacted, at most 120 characters; null when the cause has none
  rule: string;            // "B01" .. "B13", "B99" (the table in the plan, section 2.2)
  confidence: Confidence | null;   // null only when layer is "unknown"
  plain: string;           // one plain sentence
  evidence: EvidenceRef[]; // never empty unless layer is "unknown"
}
export interface Blame { rules_v: number; steps: StepBlame[]; primary: StepBlame }   // steps is never empty: B99 gives one unknown step

/** Who each layer is, in plain words (the `why` text uses these, never the layer key). */
export const LAYER_PLAIN: Readonly<Record<BlameLayer, string>> = {
  model: "the coding session",
  harness: "Loki itself",
  tool: "a tool a check needed",
  environment: "your setup, this machine or the provider account",
  routing: "the choice of the model the work started on",
  task: "the task as it is written",
  unknown: "not known: Loki's records do not say",
};

/** The layer of each hold kind HOLD_LABELS names (the closure.ts RULES names and their seal.ts held_by aliases). A convention that starts from the
 *  classes closure.ts assigns, not a measurement: every step read from this table says `mapped`. The kinds that never hold a label are NO_STEP_KINDS. */
export const LAYER_BY_KIND: Readonly<Record<string, BlameLayer>> = {
  // harness (13)
  "Loki could not finish checking": "harness", "verify stopped at its time limit": "harness", "quick re-verify only": "harness", "reverse-dependent tests dropped": "harness",
  "base not measured": "harness", "holdout not executed": "harness", "acceptance check did not answer": "harness", "harness-owned failure": "harness",
  "Wall test not executed or discarded": "harness", "Wall copy or clause": "harness", "Wall test fails at its committed path": "harness", "review did not run": "harness",
  "implement stopped at its limit": "harness",
  // tool (3)
  "suite or check timed out": "tool", "suite aborted": "tool", "check not run": "tool",
  // model (25)
  "no fail-then-pass test": "model", "only agent-authored tests": "model", "no agent-independent proof": "model", "no tests executed": "model", "Wall green on base": "model",
  "no check references a changed symbol": "model", "changed symbol not referenced": "model", "added public function not exercised": "model", "public function not exercised": "model",
  "named spec site uncovered": "model", "spec site uncovered": "model", "acceptance line not addressed": "model", "proof re-run did not pass": "model",
  "named site unchanged without a reason": "model", "review block or UNMET": "model", "review block": "model", "weakened or changed tests": "model", "weakened test": "model",
  "hidden or ignored files changed during the run": "model", "unfinished session": "model", "fix round skipped, suite failures unproven": "model", "a check fails": "model",
  "check fails": "model", "config in commit": "model", "review open": "model",
  // environment (6)
  "fails the same way on base (environment)": "environment", "no runner or no test command": "environment", "runner config": "environment", "system interpreter": "environment",
  "verify stopped at the run cap": "environment", "time ran out": "environment",
  // task (3): REVIEW-CONVERGE "review question" is a reviewer and builder disagreement on what the issue means
  "open choice the issue does not decide": "task", "spec conflict": "task", "review question": "task",
  // unknown (3): each is a mixed bag in seal.ts; the detail is resolved first, and what is left names no owner
  "open note": "unknown", "verify not proven": "unknown", "secret match": "unknown",
};
/** Hold kinds that never hold the label: a reviewer note (closure.ts closurePlan skips it) and the deep-check lines seal never puts in held_by. */
export const NO_STEP_KINDS: ReadonlySet<string> = new Set(["review note", "full suite", "full test command", "app boot", "security scan", "one reviewer", "reviewer"]);

type Data = Record<string, unknown>;
const isObj = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const cut = (v: unknown, n: number): string => redactSecrets(String(v ?? "")).replace(/\s+/g, " ").trim().slice(0, n);
const PER_RULE = 5;

/** One evidence reference to an event field. */
const evRef = (e: EventEnvelope, field: string, value: unknown): EvidenceRef => ({ source: "event", seq: e.seq, type: String(e.type), field, value: cut(value, 200) });
/** One evidence reference to a receipt field. */
const rcRef = (field: string, value: unknown): EvidenceRef => ({ source: "receipt", seq: null, type: null, field, value: cut(value, 200) });

interface Draft { rule: string; layer: BlameLayer; cause: string; subject: string | null; confidence: Confidence | null; plain: string; evidence: EvidenceRef[]; stage: string | null; at: EventEnvelope | null }

/** The step name of an event: a fix stage event is "fix round N" (N counts the fix rounds started up to it), a run-level event is "run". */
function stepName(attempt: readonly EventEnvelope[], at: EventEnvelope | null, stage: string | null): string {
  if (!at) return stage ?? "seal";
  const s = typeof at.stage === "string" && at.stage ? at.stage : null;
  if (!s) return "run";
  if (s === "fix") {
    const n = attempt.filter((e) => e.type === "stage.started" && e.stage === "fix" && e.seq <= at.seq).length;
    return `fix round ${Math.max(1, n)}`;
  }
  return s;
}

/** A stage.failed that no later stage.completed of the same stage follows (it held the run; a later completion means the run went on). */
const terminalFailures = (attempt: readonly EventEnvelope[], reason: (r: unknown) => boolean): EventEnvelope[] =>
  attempt.filter((e, i) => e.type === "stage.failed" && reason(e.data["reason"]) && !attempt.slice(i + 1).some((l) => l.type === "stage.completed" && l.stage === e.stage));

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
const BLOCKER_PLAIN: Readonly<Record<string, string>> = {
  not_a_repo: "the folder is not a git repository", git_identity: "git has no user name or email set", dirty_tracked_tree: "the checkout has uncommitted changes to tracked files",
  no_provider: "no provider is set up", not_logged_in: "the provider is not signed in", prd_missing: "the task file was not found", unsupported_flag: "a flag is not supported",
  disk: "the disk is too full", other: "a setup check failed",
};
const KIND_PLAIN = new Map<string, string>(HOLD_LABELS.flatMap((r) => r.kinds.map((k) => [k, r.plain] as const)));

/** The kind a hold line resolves to: the closure.ts rule that knows the line, else the given kind (closurePlan makes the same resolution). */
function resolveKind(line: string, own: string | null): { kind: string | null; known: boolean } {
  const trimmed = line.trim();
  if (NO_STEP_KINDS.has(trimmed)) return { kind: trimmed, known: true };
  const item = openItems({ not_proven: [line] })[0];
  if (item && !item.kind.startsWith("other: ")) return { kind: item.kind, known: true };
  if (own !== null) return { kind: own, known: own in LAYER_BY_KIND || NO_STEP_KINDS.has(own) };
  return { kind: item ? null : "", known: !item }; // "" with known: a disclosure line (no item); null: a line no rule knows
}

/** Who is responsible for one run, step by step. `receipt` is passed only when its seal is intact; null blames from the events alone. */
export function blameRun(events: readonly EventEnvelope[], receipt: Record<string, unknown> | null): Blame {
  const attempt = currentAttempt(events);
  const rc = isObj(receipt) ? receipt : null;
  const drafts: Draft[] = [];
  const add = (d: Omit<Draft, "stage" | "at"> & { at?: EventEnvelope | null; stage?: string | null }): void => {
    drafts.push({ ...d, subject: d.subject === null ? null : cut(d.subject, 120), plain: cut(d.plain, 300), stage: d.stage ?? (d.at && typeof d.at.stage === "string" && d.at.stage ? d.at.stage : null), at: d.at ?? null });
  };
  const last = (type: string, stage?: string): EventEnvelope | undefined => attempt.findLast((e) => e.type === type && (stage === undefined || e.stage === stage));
  const completed = last("run.completed");
  const verdict = str(rc?.["verdict"]) ?? str(completed?.data["verdict"]);
  const heldBy = rc && Array.isArray(rc["held_by"]) ? (rc["held_by"] as unknown[]).map((h, i) => ({ i, kind: isObj(h) ? String(h["kind"] ?? "") : "", detail: isObj(h) ? String(h["detail"] ?? "") : "" })) : null;

  // B01: the event log was changed outside Loki.
  const tamper = attempt.find((e) => e.type === "tamper.detected");
  if (tamper) add({ rule: "B01", layer: "environment", cause: "event log changed outside Loki", subject: null, confidence: "recorded", plain: "The run's event log was changed outside Loki, so its records cannot be trusted.", evidence: [evRef(tamper, "type", tamper.type)], at: tamper });

  // B02: a provider usage limit.
  const usage = usageLimitOfRun(events), escalated = attempt.filter((e) => e.type === "escalated");
  const usageEv = escalated.findLast((e) => e.data["stop"] === "usage_limit") ?? (completed && completed.data["paused"] === "usage_limit" ? completed : undefined);
  if (usage || usageEv) {
    const ev = usageEv!;
    add({ rule: "B02", layer: "environment", cause: "provider usage limit", subject: usage?.stage ?? null, confidence: "recorded", plain: "The provider's usage limit stopped the run.", evidence: [evRef(ev, ev.type === "run.completed" ? "data.paused" : "data.stop", "usage_limit")], at: ev });
  }

  // B03: the provider refused (a fatal stop code).
  for (const e of escalated) {
    const stop = str(e.data["stop"]);
    if (stop && stop.startsWith("fatal:")) { const code = stop.slice("fatal:".length); add({ rule: "B03", layer: "environment", cause: "provider refused", subject: code, confidence: "recorded", plain: `The provider refused the work (${code}).`, evidence: [evRef(e, "data.stop", stop)], at: e }); break; }
  }

  // B04: intake stopped the run and nothing completed intake later.
  for (const e of terminalFailures(attempt, () => true).filter((x) => x.stage === "intake").slice(0, 1)) {
    const b = blockerOf(e.data["blocker"]);
    add({ rule: "B04", layer: "environment", cause: b ?? "intake failed", subject: b, confidence: b ? "recorded" : "mapped", plain: `Loki stopped before any work started: ${BLOCKER_PLAIN[b ?? "other"]}.`, evidence: [evRef(e, b ? "data.blocker" : "data.reason", b ?? e.data["reason"])], at: e });
  }

  // B05: the task needs a decision.
  const conflict = conflictReasonOf(attempt), conflictEv = conflict ? attempt.findLast((e) => e.type === "stage.completed" && str(e.data["spec_conflict_reason"]) !== null) : undefined;
  const rcConflict = str(rc?.["spec_conflict_reason"]);
  if (verdict === "SPEC_CONFLICT" || conflict || rcConflict) {
    const evidence: EvidenceRef[] = [];
    if (conflictEv) evidence.push(evRef(conflictEv, "data.spec_conflict_reason", conflictEv.data["spec_conflict_reason"]));
    if (rcConflict) evidence.push(rcRef("spec_conflict_reason", rcConflict));
    if (str(rc?.["verdict"]) === "SPEC_CONFLICT") evidence.push(rcRef("verdict", "SPEC_CONFLICT"));
    else if (completed && completed.data["verdict"] === "SPEC_CONFLICT") evidence.push(evRef(completed, "data.verdict", "SPEC_CONFLICT"));
    const at = conflictEv ?? (evidence.some((r) => r.source === "event") ? completed ?? null : null);
    add({ rule: "B05", layer: "task", cause: "needs a decision", subject: null, confidence: "recorded", plain: "The task needs a decision from you before Loki can go on.", evidence, at, stage: at ? null : "seal" });
  }

  // B07: a failing check that holds the label (computed before B06, which needs it).
  const verifyEv = last("stage.completed", "verify"), wallEv = last("stage.completed", "wall");
  const b07: Draft[] = [];
  const classOf = (name: string, fc: { introduced: string[]; pre_existing: string[]; unknown: { name: string; why: string }[] } | null): "introduced" | "pre_existing" | { why: string } =>
    fc?.introduced.includes(name) ? "introduced" : fc?.pre_existing.includes(name) ? "pre_existing" : { why: fc?.unknown.find((u) => u.name === name)?.why ?? V2_NO_RECORD };
  const harnessOwned = new Set<string>([...arr(rc?.["checks"]), ...arr(verifyEv?.data["checks"])].filter((c) => isObj(c) && c["owner"] === "harness").map((c) => String((c as Data)["name"])));
  const pushCheck = (name: string, cls: ReturnType<typeof classOf>, evidence: EvidenceRef[], at: EventEnvelope | null, stage: string | null): void => {
    const d = cls === "introduced" ? { layer: "model" as const, cause: "a check fails", confidence: "recorded" as const, plain: `The check ${name} fails with the change.` }
      : cls === "pre_existing" ? { layer: "environment" as const, cause: "a failing check also fails without the change", confidence: "recorded" as const, plain: `The check ${name} fails, and it also fails without the change.` }
      : cls.why === V2_NO_RECORD && verdict === "FAILED" ? { layer: "model" as const, cause: "a check fails", confidence: "mapped" as const, plain: `The check ${name} fails with the change.` }
      : { layer: "unknown" as const, cause: "a failing check Loki could not compare with the base", confidence: null, plain: `The check ${name} fails, and Loki could not compare it with the code before the change.` };
    b07.push({ rule: "B07", ...d, subject: cut(name, 120), plain: cut(d.plain, 300), evidence, stage: stage ?? (at && typeof at.stage === "string" ? at.stage : null), at });
  };
  if (heldBy) {
    const fcRaw = rc?.["failure_classes"], fc = isObj(fcRaw) ? { introduced: arr(fcRaw["introduced"]).map(String), pre_existing: arr(fcRaw["pre_existing"]).map(String), unknown: arr(fcRaw["unknown"]).filter(isObj).map((u) => ({ name: String(u["name"]), why: String(u["why"] ?? "") })) } : null;
    for (const h of heldBy) {
      if (h.kind !== "check fails" || harnessOwned.has(h.detail)) continue;
      const cls = classOf(h.detail, fc), ev = [rcRef(`held_by[${h.i}].kind`, h.kind), rcRef(`held_by[${h.i}].detail`, h.detail)];
      if (fc && cls !== "introduced" && cls !== "pre_existing") { const k = fc.unknown.findIndex((u) => u.name === h.detail); if (k >= 0) ev.push(rcRef(`failure_classes.unknown[${k}].why`, fc.unknown[k]!.why)); }
      else if (fc) { const key = cls === "introduced" ? "introduced" : "pre_existing", k = fc[key].indexOf(h.detail); if (k >= 0) ev.push(rcRef(`failure_classes.${key}[${k}]`, h.detail)); }
      pushCheck(h.detail, cls, ev, null, "seal");
    }
  } else if (verifyEv) {
    const vdata = verifyEv.data, fc = failureClasses({ verify: vdata, ...(wallEv ? { wall: wallEv.data } : {}) }), pre = arr(vdata["pre_red_checks"]).map(String), checks = arr(vdata["checks"]);
    checks.forEach((c, i) => {
      if (!isObj(c) || !isBlockingFail(c, pre) || c["owner"] === "harness") return;
      const name = String(c["name"] ?? ""), cls = classOf(name, fc);
      if (cls !== "introduced" && cls !== "pre_existing" && !fc.unknown.some((u) => u.name === name)) return; // failureClasses left it out (pre-red or harness)
      pushCheck(name, cls, [evRef(verifyEv, `data.checks[${i}].result`, "fail"), evRef(verifyEv, `data.checks[${i}].name`, name)], verifyEv, null);
    });
  } else if (rc) {
    const fc = failureClasses({ verify: { checks: arr(rc["checks"]), pre_red_checks: arr(rc["checks"]).filter((c) => isObj(c) && c["pre_red"] === true).map((c) => String((c as Data)["name"])) } });
    arr(rc["checks"]).forEach((c, i) => {
      if (!isObj(c) || c["result"] !== "fail" || c["pre_red"] === true || c["owner"] === "harness") return;
      const name = String(c["name"] ?? "");
      pushCheck(name, classOf(name, fc), [rcRef(`checks[${i}].result`, "fail"), rcRef(`checks[${i}].name`, name)], null, "seal");
    });
  }

  // B06: the implementing session started on a weaker model, then a check failed (only when nothing escalated the route).
  if (b07.some((d) => d.layer === "model") && !attempt.some((e) => e.type === "route.escalated")) {
    const impl = last("stage.completed", "implement"), started = attempt.find((e) => e.type === "run.started");
    const cascadeRc = isObj(rc?.["cascade"]) && (rc!["cascade"] as Data)["fired"] === true;
    const down = arr(started?.data["downgrades"]).map((d, i) => ({ d, i })).find(({ d }) => isObj(d) && String(d["stage"] ?? "").split(",").map((t) => t.trim()).some((t) => t === "implement" || t === "fix" || t === "all"));
    const evidence: EvidenceRef[] = [];
    if (impl && impl.data["cascade"] === true) evidence.push(evRef(impl, "data.cascade", "true"));
    if (cascadeRc) evidence.push(rcRef("cascade.fired", "true"));
    if (down && started) evidence.push(evRef(started, `data.downgrades[${down.i}].stage`, (down.d as Data)["stage"]));
    if (evidence.length) {
      const model = down ? str((down.d as Data)["model"]) : cascadeRc ? str((rc!["cascade"] as Data)["from"]) : null;
      const at = evidence[0]!.source === "event" ? (evidence[0]!.seq === impl?.seq ? impl! : started!) : null;
      add({ rule: "B06", layer: "routing", cause: "started on a weaker model, then a check failed", subject: model, confidence: "mapped", plain: "The work started on a weaker model, and a check then failed.", evidence, at, stage: at ? null : "seal" });
    }
  }
  // B07 steps: at most PER_RULE, the first sentence carries the full count.
  for (const layer of ["model", "environment", "unknown"] as const) {
    const ofLayer = b07.filter((d) => d.layer === layer);
    if (ofLayer.length > 1) {
      const n = ofLayer.length;
      ofLayer[0]!.plain = cut(layer === "model" ? `${n} checks fail with the change; the first is ${ofLayer[0]!.subject}.` : layer === "environment" ? `${n} failing checks also fail without the change; the first is ${ofLayer[0]!.subject}.` : `${n} failing checks could not be compared with the code before the change; the first is ${ofLayer[0]!.subject}.`, 300);
    }
    drafts.push(...ofLayer.slice(0, PER_RULE));
  }

  // B08: a check Loki itself owns did not pass.
  const b08: Draft[] = [], seen08 = new Set<string>();
  const own = (name: string, ref: EvidenceRef, at: EventEnvelope | null): void => { if (seen08.has(name)) return; seen08.add(name); b08.push({ rule: "B08", layer: "harness", cause: "a check Loki owns did not pass", subject: cut(name, 120), confidence: "recorded", plain: cut(`The check ${name}, which Loki itself owns, did not pass.`, 300), evidence: [ref], stage: at ? (typeof at.stage === "string" ? at.stage : null) : "seal", at }); };
  arr(rc?.["checks"]).forEach((c, i) => { if (isObj(c) && c["owner"] === "harness" && c["result"] !== "pass") own(String(c["name"] ?? ""), rcRef(`checks[${i}].owner`, "harness"), null); });
  if (verifyEv) arr(verifyEv.data["checks"]).forEach((c, i) => { if (isObj(c) && c["owner"] === "harness" && c["result"] !== "pass") own(String(c["name"] ?? ""), evRef(verifyEv, `data.checks[${i}].owner`, "harness"), verifyEv); });
  for (const e of attempt) if (e.type === "test.result" && e.data["owner"] === "harness" && e.data["result"] !== "pass") own(String(e.data["name"] ?? ""), evRef(e, "data.owner", "harness"), e);
  if (b08.length > 1) b08[0]!.plain = cut(`${b08.length} checks Loki itself owns did not pass; the first is ${b08[0]!.subject}.`, 300);
  drafts.push(...b08.slice(0, PER_RULE));

  // B09: the run's own time or cost cap.
  const capEv = attempt.find((e) => e.type === "cap.hit") ?? terminalFailures(attempt, (r) => r === "cap")[0];
  if (capEv) {
    const st = typeof capEv.stage === "string" && capEv.stage ? capEv.stage : null;
    add({ rule: "B09", layer: "environment", cause: "the run's time or cost cap was reached", subject: st, confidence: "mapped", plain: `The run reached its time or cost cap${st ? ` during ${st}` : ""}.`, evidence: [evRef(capEv, capEv.type === "cap.hit" ? "type" : "data.reason", capEv.type === "cap.hit" ? "cap.hit" : "cap")], at: capEv });
  }

  // B10: a stage reached its time limit and nothing completed that stage later (closure.ts ownReason words a limit as Loki's own).
  const harnessLimit = isObj(rc?.["implement_limit"]) && (rc!["implement_limit"] as Data)["owner"] === "harness";
  for (const e of terminalFailures(attempt, (r) => r === "limit").slice(0, PER_RULE)) {
    const st = String(e.stage ?? "running");
    const evidence = [evRef(e, "data.reason", "limit")];
    if (harnessLimit && st === "implement") evidence.push(rcRef("implement_limit.owner", "harness"));
    add({ rule: "B10", layer: "harness", cause: `${st} reached its time limit`, subject: st, confidence: harnessLimit && st === "implement" ? "recorded" : "mapped", plain: `The ${st} stage reached its time limit.`, evidence, at: e });
  }

  // B11: a check that did not run.
  const b11: Draft[] = [];
  if (heldBy) {
    for (const h of heldBy) if (h.kind === "check not run" && !harnessOwned.has(h.detail)) b11.push({ rule: "B11", layer: "tool", cause: "a check did not run", subject: cut(h.detail, 120), confidence: "mapped", plain: cut(`The check ${h.detail} did not run.`, 300), evidence: [rcRef(`held_by[${h.i}].kind`, h.kind), rcRef(`held_by[${h.i}].detail`, h.detail)], stage: "seal", at: null });
  } else {
    const src = verifyEv ? arr(verifyEv.data["checks"]) : arr(rc?.["checks"]);
    src.forEach((c, i) => {
      if (!isObj(c) || c["result"] !== "not_run" || c["owner"] === "harness" || c["repo_skipped"] === true) return;
      const name = String(c["name"] ?? "");
      b11.push({ rule: "B11", layer: "tool", cause: "a check did not run", subject: cut(name, 120), confidence: "mapped", plain: cut(`The check ${name} did not run.`, 300), evidence: [verifyEv ? evRef(verifyEv, `data.checks[${i}].result`, "not_run") : rcRef(`checks[${i}].result`, "not_run")], stage: verifyEv ? "verify" : "seal", at: verifyEv ?? null });
    });
  }
  if (b11.length > 1) b11[0]!.plain = cut(`${b11.length} checks did not run; the first is ${b11[0]!.subject}.`, 300);
  drafts.push(...b11.slice(0, PER_RULE));

  // B12: the other holds, by kind. Lines no rule knows become one unknown step.
  const b12: Draft[] = [], unknownLines: { line: string; ref: EvidenceRef; at: EventEnvelope | null }[] = [];
  const OWNED_ELSEWHERE = new Set(["check fails", "a check fails", "check not run", "spec conflict"]); // B07, B11 and B05 own these
  const hold = (line: string, own: string | null, refs: EvidenceRef[], at: EventEnvelope | null): void => {
    const r = resolveKind(line, own);
    if (r.kind === "") return; // a disclosure line: never a hold
    if (r.kind === null || !r.known) { unknownLines.push({ line, ref: refs[refs.length - 1]!, at }); return; }
    if (NO_STEP_KINDS.has(r.kind) || OWNED_ELSEWHERE.has(r.kind)) return;
    const layer = LAYER_BY_KIND[r.kind]!;
    b12.push({ rule: "B12", layer, cause: r.kind, subject: null, confidence: layer === "unknown" ? null : "mapped", plain: cut(layer === "unknown" ? `${KIND_PLAIN.get(r.kind) ?? "An open item"} The record does not say whose it is.` : KIND_PLAIN.get(r.kind) ?? r.kind, 300), evidence: refs, stage: at ? (typeof at.stage === "string" && at.stage ? at.stage : null) : "seal", at });
  };
  if (heldBy) {
    for (const h of heldBy) {
      if (h.kind === "check fails" || h.kind === "check not run") continue; // B07 and B11 read these
      hold(h.detail, h.kind, [rcRef(`held_by[${h.i}].kind`, h.kind), rcRef(`held_by[${h.i}].detail`, h.detail)], null);
    }
  } else {
    const sealedEv = last("receipt.sealed"), lines = rc ? { ev: null, list: arr(rc["not_proven"]), field: "not_proven" }
      : sealedEv && Array.isArray(sealedEv.data["not_proven"]) ? { ev: sealedEv, list: arr(sealedEv.data["not_proven"]), field: "data.not_proven" }
      : completed && Array.isArray(completed.data["not_proven"]) ? { ev: completed, list: arr(completed.data["not_proven"]), field: "data.not_proven" }
      : verifyEv ? { ev: verifyEv, list: arr(verifyEv.data["not_proven"]), field: "data.not_proven" } : { ev: null, list: [], field: "not_proven" };
    lines.list.forEach((l, i) => { if (typeof l === "string" && l !== "") hold(l, null, [lines.ev ? evRef(lines.ev, `${lines.field}[${i}]`, l) : rcRef(`${lines.field}[${i}]`, l)], lines.ev); });
  }
  const seen12 = new Set<string>();
  for (const d of b12) { if (seen12.has(d.cause) || seen12.size >= PER_RULE) continue; seen12.add(d.cause); drafts.push(d); } // one step per kind
  if (unknownLines.length) {
    const n = unknownLines.length, first = unknownLines[0]!;
    drafts.push({ rule: "B12", layer: "unknown", cause: "lines no rule knows", subject: null, confidence: null, plain: cut(`${n} ${plural(n, "line", "lines")} on the record name no cause Loki knows; the first is: ${first.line}`, 300), evidence: unknownLines.slice(0, 3).map((u) => u.ref), stage: first.at ? (typeof first.at.stage === "string" && first.at.stage ? first.at.stage : null) : "seal", at: first.at });
  }

  // B13: fix rounds left the same failures.
  const stalled = escalated.find((e) => e.data["stop"] === "stalled");
  if (stalled) add({ rule: "B13", layer: "model", cause: "fix rounds left the same failures", subject: null, confidence: "mapped", plain: "Fix rounds left the same failures.", evidence: [evRef(stalled, "data.stop", "stalled")], at: stalled });

  // B99: nothing above matched.
  if (!drafts.length) drafts.push({ rule: "B99", layer: "unknown", cause: "no record says why", subject: null, confidence: null, plain: completed ? "No record says why the run ended below VERIFIED." : "The run ended without a final record, and no record says why.", evidence: [], stage: null, at: null });

  // Primary: the first step in rule order, except that an unknown step never outranks a known one.
  const ruleOrder = (d: Draft): number => Number(d.rule.slice(1)); // B06 is decided after B07 is read, and still ranks before it
  const byRule = drafts.map((d, i) => ({ d, i })).sort((a, b) => ruleOrder(a.d) - ruleOrder(b.d) || a.i - b.i).map((x) => x.d);
  const primaryDraft = byRule.find((d) => d.layer !== "unknown") ?? byRule[0]!;
  const toStep = (d: Draft): StepBlame => ({
    step: stepName(attempt, d.at, d.stage), stage: d.at ? (typeof d.at.stage === "string" && d.at.stage ? d.at.stage : null) : d.stage, seq: d.evidence.find((r) => r.source === "event")?.seq ?? null,
    layer: d.layer, cause: d.cause, subject: d.subject, rule: d.rule, confidence: d.layer === "unknown" ? null : d.confidence, plain: d.plain, evidence: d.evidence,
  });
  const steps = byRule.map((d) => ({ d, s: toStep(d) }));
  const ordered = steps.map((x, i) => ({ ...x, i })).sort((a, b) => (a.s.seq ?? Number.MAX_SAFE_INTEGER) - (b.s.seq ?? Number.MAX_SAFE_INTEGER) || a.i - b.i);
  return { rules_v: BLAME_RULES_V, steps: ordered.map((x) => x.s), primary: steps.find((x) => x.d === primaryDraft)!.s };
}

/** The hold kinds B11 and B12 resolve, in record order (held_by when the receipt has it, else the not_proven lines through openItems, then a check that did not run). A failing check is B07's, not a hold kind here. */
export function holdKindsOf(events: readonly EventEnvelope[], receipt: Record<string, unknown> | null): string[] {
  const attempt = currentAttempt(events), rc = isObj(receipt) ? receipt : null, out: string[] = [];
  if (rc && Array.isArray(rc["held_by"])) {
    for (const h of rc["held_by"] as unknown[]) {
      if (!isObj(h)) continue;
      const kind = String(h["kind"] ?? "");
      if (kind === "check fails") continue; // B07 reads it; hold_kinds are what B11 and B12 resolve
      const r = kind === "check not run" ? { kind, known: true } : resolveKind(String(h["detail"] ?? ""), kind);
      if (r.kind && r.known && !NO_STEP_KINDS.has(r.kind)) out.push(r.kind);
    }
    return out;
  }
  const sealed = attempt.findLast((e) => e.type === "receipt.sealed"), done = attempt.findLast((e) => e.type === "run.completed"), verify = attempt.findLast((e) => e.type === "stage.completed" && e.stage === "verify");
  const list = rc ? arr(rc["not_proven"]) : Array.isArray(sealed?.data["not_proven"]) ? arr(sealed!.data["not_proven"]) : Array.isArray(done?.data["not_proven"]) ? arr(done!.data["not_proven"]) : arr(verify?.data["not_proven"]);
  for (const l of list) { if (typeof l !== "string" || l === "") continue; const r = resolveKind(l, null); if (r.kind && r.known && !NO_STEP_KINDS.has(r.kind)) out.push(r.kind); }
  const checks = rc ? arr(rc["checks"]) : arr(verify?.data["checks"]);
  if (checks.some((c) => isObj(c) && c["result"] === "not_run" && c["owner"] !== "harness" && c["repo_skipped"] !== true)) out.push("check not run");
  return out;
}

/** The blame key a mark is about: the primary step's rule and cause. */
export const blameKey = (b: Blame): string => `${b.primary.rule}:${b.primary.cause}`;
/** A stable short key for a text (a reviewer finding): the first 12 hex of its sha256. */
export const shortKey = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);
