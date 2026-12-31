// The ship journal owns history. This module owns admission of a whole business metric window,
// which neither a point-in-time health probe nor a per-order payment report can establish.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { outcomeId, outcomeInput, receiverDigest, type OutcomeExpectation } from "../plan/record.ts";
import { isRecord } from "../util/atomic.ts";
import { kidOf, pubFor } from "../util/receipt_signer.ts";
import { parseRemote, withGate } from "../util/repo_record.ts";
import { appendShip, isEnvironment, newShipId, personOf, readShipJournal, sessionProblem, shipFile, type Environment, type ReadLine } from "./ledger.ts";

export interface OutcomePredecessor {
  recovery_sha256?: string;
  move: string; boundary_sha256: string; installation_sha256: string;
  composite_sha256: string; release_sha256: string; miss: string; miss_sha256: string; opened_at: string;
}
interface OutcomeSite {
  scope: "offline_simulation" | "rehearsal" | "deployment";
  repository: string; goal_sha256: string; expectation_sha256: string;
  composite_sha256: string; release_sha256: string; installation_sha256: string;
  move: string; target: string; environment: Environment; deployed_at: string;
  observer: string; max_age_s: number;
  predecessor?: OutcomePredecessor;
}
/** A predecessor as the journal gives it, without the one-use permit a production replacement adds. */
export const withoutPermit = (p: OutcomePredecessor | undefined): OutcomePredecessor | undefined => {
  if (!p) return p;
  const { recovery_sha256: _permit, ...rest } = p;
  return rest;
};
export interface OutcomeBoundary extends OutcomeSite {
  expectation: OutcomeExpectation;
  boundary_sha256: string;
}
export interface OutcomeReport {
  schema: "loki.outcome-window/1"; boundary_sha256: string; generation: number;
  started_at: string; ended_at: string; observed_at: string;
  samples: number; value: number; complete: true; signature: string;
}
export interface OutcomeSample {
  record: string; sha256: string; state: "met" | "missed"; report: OutcomeReport; admitted_at: string;
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const digest = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s) && !/^0+$/.test(s);
const id = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(s);
const instant = (s: unknown): number => {
  if (typeof s !== "string" || !Number.isFinite(Date.parse(s)) || new Date(s).toISOString() !== s)
    throw new Error("Expected a complete UTC time with milliseconds.");
  return Date.parse(s);
};

/** Construct only from the signed goal, trusted observer policy and the actual installation.
 * The observer's report cannot choose the public key, the goal, or a different scope. */
export function outcomeBoundary(site: OutcomeSite, input: OutcomeExpectation): OutcomeBoundary {
  const expected = outcomeInput(input, site.goal_sha256);
  if (!expected || !digest(site.goal_sha256) || outcomeId(expected) !== site.expectation_sha256 ||
      ![site.composite_sha256, site.release_sha256, site.installation_sha256, site.observer].every(digest) ||
      !id(site.repository) || !id(site.move) || !id(site.target) || !isEnvironment(site.environment) ||
      !["deployment", "rehearsal", "offline_simulation"].includes(site.scope) ||
      (site.environment === "production" && site.scope !== "deployment") ||
      !Number.isSafeInteger(site.max_age_s) || site.max_age_s < 1 || site.max_age_s > 86400)
    throw new Error("The outcome agreement and installation do not match.");
  const observer = expected.observer;
  if ((!observer && site.scope !== "offline_simulation") || (observer && (observer.public_key !== site.observer ||
      observer.target !== site.target || observer.environment !== site.environment || observer.max_age_s !== site.max_age_s)))
    throw new Error("The observer or destination differs from the agreement.");
  const deployed = instant(site.deployed_at);
  const prior = site.predecessor;
  // A replacement outside a rehearsal carries the digest of the one-use permit that allowed it.
  const permitted = !!prior && site.scope === "deployment" && digest(prior.recovery_sha256);
  if (prior !== undefined && (!prior || !(permitted || (site.scope === "rehearsal" && site.environment !== "production" && prior.recovery_sha256 === undefined)) ||
      Object.keys(prior).length !== (permitted ? 9 : 8) || !id(prior.move) || prior.move === site.move || !id(prior.miss) ||
      ![prior.boundary_sha256, prior.installation_sha256, prior.composite_sha256, prior.release_sha256, prior.miss_sha256].every(digest) ||
      prior.installation_sha256 === site.installation_sha256 || instant(prior.opened_at) > deployed))
    throw new Error("The preceding incident does not match this installation.");
  // Existing installations retain their original signed message. When a
  // predecessor is present the observer must acknowledge that exact miss.
  const boundary_sha256 = hash(JSON.stringify(["loki.outcome-boundary/1", site.scope, site.repository,
    site.goal_sha256, site.expectation_sha256, site.composite_sha256, site.release_sha256,
    site.installation_sha256, site.move, site.target, site.environment, site.deployed_at, site.observer, site.max_age_s,
    ...(prior ? [prior.move, prior.boundary_sha256, prior.installation_sha256, prior.composite_sha256,
      prior.release_sha256, prior.miss, prior.miss_sha256, prior.opened_at, ...(prior.recovery_sha256 ? [prior.recovery_sha256] : [])] : [])]));
  return { scope: site.scope, repository: site.repository, goal_sha256: site.goal_sha256,
    expectation_sha256: site.expectation_sha256, composite_sha256: site.composite_sha256,
    release_sha256: site.release_sha256, installation_sha256: site.installation_sha256, move: site.move,
    target: site.target, environment: site.environment, deployed_at: site.deployed_at,
    observer: site.observer, max_age_s: site.max_age_s, expectation: expected, boundary_sha256,
    ...(prior ? { predecessor: { ...prior } } : {}) };
}

export function outcomeMessage(r: Omit<OutcomeReport, "signature">): string {
  return JSON.stringify([r.schema, r.boundary_sha256, r.generation, r.started_at, r.ended_at, r.observed_at, r.samples, r.value, r.complete]);
}

function sample(boundary: OutcomeBoundary, raw: unknown, record: string, at: string, checkJournalSigner = true): OutcomeSample {
  if (!isRecord(raw) || Object.keys(raw).sort().join(",") !==
      "boundary_sha256,complete,ended_at,generation,observed_at,samples,schema,signature,started_at,value" ||
      raw.schema !== "loki.outcome-window/1" || raw.boundary_sha256 !== boundary.boundary_sha256 ||
      raw.complete !== true || typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation) || raw.generation < 1 ||
      typeof raw.samples !== "number" || !Number.isSafeInteger(raw.samples) || raw.samples < (boundary.expectation.observer?.min_samples ?? 1) ||
      typeof raw.value !== "number" || !Number.isFinite(raw.value) || typeof raw.signature !== "string" || !/^[a-f0-9]{128}$/.test(raw.signature))
    throw new Error("The report is incomplete or names a different outcome.");
  const start = instant(raw.started_at), end = instant(raw.ended_at), read = instant(raw.observed_at), admitted = instant(at);
  if (start < instant(boundary.deployed_at) || end - start !== boundary.expectation.window_seconds * 1000 ||
      read < end || admitted < read || admitted - end >= boundary.max_age_s * 1000)
    throw new Error("The report must cover a fresh, complete window after deployment.");
  const report = raw as unknown as OutcomeReport;
  const message = outcomeMessage(report);
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(boundary.observer, "hex").toString("base64url") }, format: "jwk" });
  // Acceptance requires two roles even if the journal key was rotated.
  if (checkJournalSigner && pubFor(kidOf(key))) throw new Error("Use an observation key independent of the delivery journal.");
  if (!verify(null, Buffer.from(message), key, Buffer.from(report.signature, "hex")))
    throw new Error("The configured observer did not sign this outcome.");
  const { direction, target } = boundary.expectation;
  const met = direction === "increase" ? report.value >= target : report.value <= target;
  return { record, sha256: hash(message), state: met ? "met" : "missed", report, admitted_at: at };
}

/** Reopen one former observation against a separately authenticated agreement.
 * The caller corroborates the original owner record and admitted installation.
 * Journal admission checks machine/observer role separation. Historical replay
 * uses the pinned observer key without consulting the current machine keyring.
 */
export function historicalRehearsalWindow(boundary: OutcomeBoundary, expected: OutcomeExpectation, report: unknown, recordedAt: string) {
  if (boundary.scope !== "rehearsal" || boundary.environment === "production")
    throw new Error("Historical observation requires an approved local rehearsal.");
  const canonical = outcomeBoundary(boundary, expected);
  if (!isDeepStrictEqual(canonical, boundary)) throw new Error("The historical rehearsal boundary changed.");
  const { state, sha256: evidence_sha256, report: read } = sample(canonical, report, "", recordedAt, false);
  const { value, samples, generation, observed_at } = read;
  return { state, value, samples, generation, observed_at,
    expires_at: new Date(instant(read.ended_at) + canonical.max_age_s * 1000).toISOString(), evidence_sha256 };
}

export interface OutcomeRepair {
  miss: string; reference: string; by: string; from_move?: string;
  /** Who allowed the repair, as the operator named them. Absent on rows written before it was asked. */
  allowed_by?: string;
}
interface RepairNote extends OutcomeRepair {
  record: string; reported_at: string;
}
export interface WriterReceiverScope {
  assignment_sha256: string; single_sha256: string; receiver_sha256: string;
  alias: string; host: string; repo: string; base_ref: string; head: string;
}
export interface RehearsalAdjustment {
  subject_sha256: string; service_evidence_sha256: string; adjustment_sha256: string;
}
export type LocalOutcomeBinding = Readonly<{
  action_sha256: string; hold: string; miss: string; repair: string; reference: string;
  /** Recheck at the compare-and-set. Reading a past effect needs no fresh miss. */
  current(): boolean;
}>;
export interface LocalOutcomeAdapter {
  adjustment_sha256: string;
  read(action: string, binding: LocalOutcomeBinding): "pending" | "applied" | "conflict";
  applyOnce?(action: string, binding: LocalOutcomeBinding): void;
}
export interface ProgramAdjustmentRequest {
  boundary_sha256: string; expectation_sha256: string; miss: string; repair: string; reference: string;
  adjustment: RehearsalAdjustment;
  current(): boolean;
}
export interface AppliedOutcomeEffect {
  state: "applied"; hold: string; action_sha256: string; record: string; observed_at: string;
}
export type OutcomeRepairEffect = AppliedOutcomeEffect |
  { state: "awaiting_effect"; hold: string; action_sha256: string };
export interface RecoverySubject {
  activation: string; request_sha256: string; commit: string; subject_sha256: string;
  serving_sha256: string; service_evidence_sha256: string; adjustment_sha256: string;
}
export interface RecoveryAuthority {
  hold: string; id: string; actor: string; at: string; action_sha256: string;
  current(): boolean;
}
export interface OutcomeIncident {
  miss: string; miss_sha256: string; opened_at: string;
  state: "open" | "awaiting_observation" | "target_restored";
  repair?: Pick<RepairNote, "record" | "reference" | "reported_at" | "by" | "allowed_by">;
  effect?: OutcomeRepairEffect;
  origin?: { record: string; sha256: string; admitted_at: string; generation: number };
  restored?: { record: string; sha256: string; admitted_at: string; started_at: string; generation: number };
  restored_by?: string;
}
export interface OutcomeReplacement {
  source: OutcomePredecessor;
  scope: "rehearsal" | "deployment"; goal_sha256: string; expectation_sha256: string;
  move: string; composite_sha256: string; release_sha256: string; installation_sha256: string; boundary_sha256: string;
  target: string; environment: Environment; deployed_at: string;
  state: "awaiting_reference" | "awaiting_observation" | "missed_again" | "restored";
  repair?: OutcomeIncident["repair"];
  first_window?: { record: string; sha256: string; started_at: string; admitted_at: string; state: OutcomeSample["state"] };
}
const validRepair = (value: OutcomeRepair) => typeof value.reference === "string" &&
  (value.from_move === undefined || id(value.from_move)) &&
  /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.reference) && typeof value.by === "string" &&
  !!value.by && personOf(value.by, {}) === value.by &&
  (value.allowed_by === undefined || (typeof value.allowed_by === "string" && !!value.allowed_by && personOf(value.allowed_by, {}) === value.allowed_by));

function follows(previous: OutcomeSample | undefined, current: OutcomeSample, boundary: OutcomeBoundary, repair?: RepairNote) {
  if (repair && instant(current.admitted_at) < instant(repair.reported_at))
    throw new Error("The deployment clock is behind its latest repair report.");
  if (current.report.generation !== (previous?.report.generation ?? 0) + 1 ||
      (previous && (instant(current.report.started_at) < instant(previous.report.ended_at) ||
        instant(current.report.observed_at) < instant(previous.report.observed_at) ||
        instant(current.admitted_at) < instant(previous.admitted_at))))
    throw new Error("Outcome windows must be consecutive generations without overlap.");
  if (!previous && boundary.predecessor && current.state === "met" &&
      (!repair || repair.from_move !== boundary.predecessor.move || instant(current.report.started_at) < instant(repair.reported_at)))
    throw new Error("Recovery on a replacement needs the preceding miss and a fresh window after the repair reference.");
  // A delayed older success must not clear an incident the observer could
  // not yet have seen. A bound adjustment separately fences later windows.
  if (previous?.state === "missed" && current.state === "met" &&
      (!repair || instant(current.report.started_at) < instant(repair.reported_at)))
    throw new Error("Recovery needs a fresh window starting after the recorded miss and repair.");
}

const siteOf = ({ expectation: _expected, boundary_sha256: _hash, ...site }: OutcomeBoundary): OutcomeSite => site;
function historyLines(root: string): ReadLine[] {
  const journal = readShipJournal(root);
  if (!journal.complete) throw new Error("The deployment record could not be confirmed.");
  return journal.lines;
}

// Promotion and remediation use the same observation. A simulation can
// demonstrate a hold and a later recovery but never authorize a rollout.
function promotion(boundary: OutcomeBoundary, last?: OutcomeSample) {
  if (!last) return { state: "held", reason: "missing" } as const;
  const now = Date.now();
  if (now < instant(last.admitted_at)) return { state: "held", reason: "stale" } as const;
  // A proven miss stays a miss however old it is. Age only takes away a pass.
  if (last.state === "missed") return { state: "held", reason: "missed" } as const;
  if (now >= instant(last.report.ended_at) + boundary.max_age_s * 1000) return { state: "held", reason: "stale" } as const;
  if (boundary.scope === "offline_simulation") return { state: "held", reason: "simulation" } as const;
  const { boundary_sha256, move } = boundary;
  return { state: "eligible", pin: { boundary_sha256, move, record: last.record, sha256: last.sha256 } } as const;
}

export function outcomePromotion(root: string, boundary: OutcomeBoundary) {
  return promotion(boundary, timeline(root, boundary).rows.at(-1));
}

function heldAction(boundary: OutcomeBoundary, last: OutcomeSample, hold: string, subject: RecoverySubject) {
  const { activation, request_sha256, commit, subject_sha256, serving_sha256, service_evidence_sha256, adjustment_sha256 } = subject;
  if (!id(hold) || !id(activation) || !/^[a-f0-9]{40}$/.test(commit) || last.state !== "missed" ||
      ![request_sha256, subject_sha256, serving_sha256, service_evidence_sha256, adjustment_sha256].every(digest))
    throw new Error("The requested correction is not tied to a missed installation.");
  return hash(JSON.stringify(["loki.outcome-action/1", boundary.boundary_sha256, boundary.move,
    boundary.release_sha256, boundary.installation_sha256, hold, last.record, last.sha256,
    activation, request_sha256, commit, subject_sha256, serving_sha256, service_evidence_sha256, adjustment_sha256]));
}

function holdData(boundary: OutcomeBoundary, last: OutcomeSample, hold: string, subject: RecoverySubject) {
  return { act: "outcome_promotion", status: "held", reason: "missed", scope: boundary.scope,
    move: boundary.move, boundary_sha256: boundary.boundary_sha256, release_sha256: boundary.release_sha256,
    installation_sha256: boundary.installation_sha256, miss_record: last.record, miss_sha256: last.sha256,
    subject, action_sha256: heldAction(boundary, last, hold, subject) };
}

const writerRequest = (b: OutcomeBoundary) =>
  hash(JSON.stringify(["loki.writer.request/1", b.expectation.request_ref, b.goal_sha256, b.expectation_sha256]));

function writerSubject(boundary: OutcomeBoundary, commit: string, adjustment: RehearsalAdjustment): RecoverySubject {
  return { activation: boundary.move, request_sha256: writerRequest(boundary), commit,
    subject_sha256: adjustment.subject_sha256, serving_sha256: boundary.installation_sha256,
    service_evidence_sha256: adjustment.service_evidence_sha256, adjustment_sha256: adjustment.adjustment_sha256 };
}

function pairedRepairMatches(lines: ReadLine[], move: ReadLine, local: ReadLine, boundary: OutcomeBoundary): boolean {
  const d = move.data, scope = d.writer_receiver_scope;
  const peer = Array.isArray(d.receiver_pins) && d.receiver_pins.length === 1 ? d.receiver_pins[0] : undefined;
  const archive = Array.isArray(d.writer_protected_members) && d.writer_protected_members.length === 1 ? d.writer_protected_members[0] : undefined;
  const primary = local.data.writer_protected, installs = d.moved;
  const observer = boundary.expectation.observer;
  const started = lines.find(l => l.id === move.id && l.kind === "program" && l.data.end === "started");
  if (!started?.trusted || started.by !== move.by || started.target !== move.target || started.environment !== move.environment ||
      lines.indexOf(started) >= lines.indexOf(local) || lines.indexOf(local) >= lines.indexOf(move) ||
      !isDeepStrictEqual(started.data.writer_receiver_scope, scope) || !isDeepStrictEqual(started.data.receiver_pins, d.receiver_pins) ||
      started.data.writer_terminal_sha256 !== d.writer_terminal_sha256 ||
      started.data.writer_protected_sha256 !== d.writer_protected_sha256 ||
      d.program !== boundary.goal_sha256.slice(0, 16) || !observer || observer.public_key !== boundary.observer || observer.target !== boundary.target ||
      observer.environment !== boundary.environment ||
      !isRecord(scope) || Object.keys(scope).length !== 8 ||
      ![scope.assignment_sha256, scope.single_sha256, scope.receiver_sha256].every(digest) ||
      typeof scope.alias !== "string" || scope.alias === "." || !id(scope.alias) ||
      typeof scope.host !== "string" || !/^[a-z0-9][a-z0-9.-]*(?::[1-9][0-9]{0,4})?$/.test(scope.host) ||
      typeof scope.repo !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(scope.repo) ||
      typeof scope.base_ref !== "string" || !scope.base_ref.startsWith("refs/heads/") ||
      typeof scope.head !== "string" || !/^(?!0+$)[a-f0-9]{40}$/.test(scope.head) ||
      !isRecord(peer) || Object.keys(peer).length !== 6 || peer.name !== scope.alias || peer.commit !== scope.head ||
      !id(peer.deployment) || peer.deployment === local.id || !digest(peer.target_sha256) ||
      !isRecord(archive) || archive.step !== "." || !isRecord(primary) || Object.keys(primary).length !== 3 ||
      typeof archive.tree !== "string" || !/^(?!0+$)[a-f0-9]{40}$/.test(archive.tree) || !digest(archive.archive_sha256) ||
      primary.tree !== archive.tree || primary.archive_sha256 !== archive.archive_sha256 || primary.receipt_sha256 !== boundary.release_sha256 ||
      !isDeepStrictEqual(d.order, ["."]) || !isDeepStrictEqual(d.rolled_back, []) ||
      !isDeepStrictEqual(installs, [{ step: ".", ship: local.id, end: "accepted" }]) ||
      !digest(local.data.target_sha256) || local.data.provider !== "rehearsal" || local.data.rehearsal !== true ||
      !isDeepStrictEqual(local.data.program_expectation, { goal_sha256: boundary.goal_sha256,
        expectation_sha256: boundary.expectation_sha256, composite_sha256: boundary.composite_sha256 })) return false;
  const repo = parseRemote(`https://${scope.host}/${scope.repo}.git`);
  if (!repo || new URL(`https://${scope.host}`).host !== scope.host || repo.key !== peer.repository ||
      repo.key === boundary.repository || !boundary.repository.startsWith(repo.host + "/") ||
      receiverDigest(scope.host, scope.repo, scope.base_ref, scope.head) !== scope.receiver_sha256 ||
      typeof peer.installed_at !== "string" || !(Date.parse(peer.installed_at) <= instant(started.at))) return false;
  const installed = { name: ".", repository: boundary.repository, commit: local.commit, deployment: local.id,
    installed_at: local.at, target_sha256: local.data.target_sha256,
    writer_protected: { receipt_sha256: primary.receipt_sha256, tree: primary.tree, archive_sha256: primary.archive_sha256 } };
  const preinstalled = { name: peer.name, repository: peer.repository, commit: peer.commit, deployment: peer.deployment,
    installed_at: peer.installed_at, target_sha256: peer.target_sha256 };
  return hash(JSON.stringify(["loki.installed-program/1", boundary.move, boundary.target, boundary.environment, [installed, preinstalled]])) ===
    boundary.installation_sha256;
}

function requireActivation(lines: ReadLine[], boundary: OutcomeBoundary, subject: RecoverySubject) {
  // Protected local rehearsal has a signed parent and a matching primary deployment.
  // The independent offline simulation has its own activation below.
  if (boundary.scope === "rehearsal") {
    const moves = lines.filter(l => l.id === boundary.move && l.kind === "program" && l.data.end !== "started");
    const move = moves[0], d = move?.data;
    const local = lines.filter(l => l.kind === "deploy" && l.data.program_move === boundary.move &&
      l.target === boundary.target && l.environment === boundary.environment && l.data.end === "accepted");
    const paired = d?.writer_receiver_scope !== undefined;
    if ((paired ? !["preview", "staging"].includes(boundary.environment) : boundary.environment !== "staging") ||
        boundary.predecessor || subject.activation !== boundary.move ||
        subject.request_sha256 !== writerRequest(boundary) || subject.serving_sha256 !== boundary.installation_sha256 ||
        moves.length !== 1 || !move?.trusted || move.by !== "owner" || move.environment !== boundary.environment ||
        move.target !== boundary.target || instant(move.at) > instant(boundary.deployed_at) || !d ||
        d.rehearsal !== true || d.ok !== true || d.reverse !== false ||
        d.writer_protected_sha256 !== boundary.release_sha256 || !digest(d.writer_terminal_sha256) ||
        !digest(d.writer_review_sha256) || d.goal_sha256 !== boundary.goal_sha256 ||
        d.expectation_sha256 !== boundary.expectation_sha256 || d.composite_sha256 !== boundary.composite_sha256 ||
        !Array.isArray(d.writer_protected_members) || (!paired && d.writer_protected_members.length < 2) ||
        local.length !== 1 || !local[0]?.trusted || local[0].commit !== subject.commit ||
        local[0].data.verified !== true || !isRecord(local[0].data.writer_protected) ||
        (paired && !pairedRepairMatches(lines, move, local[0], boundary)))
      throw new Error("The protected writer installation does not cover this correction.");
    return move;
  }
  const activation = lines.filter(l => l.id === subject.activation);
  const approved = activation[0];
  if (boundary.scope !== "offline_simulation" || boundary.environment !== "staging" ||
      activation.length !== 1 || !approved || approved.kind !== "yes" || !approved.by ||
      approved.data.act !== "offline_order_activation" ||
      approved.environment !== boundary.environment || approved.target !== boundary.target ||
      approved.commit !== subject.commit || instant(approved.at) > instant(boundary.deployed_at) ||
      approved.data.scope !== boundary.scope || approved.data.request_sha256 !== subject.request_sha256 ||
      approved.data.release_sha256 !== boundary.release_sha256 || approved.data.subject_sha256 !== subject.subject_sha256 ||
      approved.data.serving_sha256 !== subject.serving_sha256)
    throw new Error("The signed activation does not cover this recovery.");
  return approved;
}

/** Record an actual policy refusal. Nothing supplied by the caller can set
 * the decision, select an earlier observation or confer authority to write. */
export function recordOutcomeHold(root: string, boundary: OutcomeBoundary, subject: RecoverySubject, current: () => boolean, expectedMiss?: string) {
  return withGate(shipFile(root) + ".gate", () => {
    if (!current()) throw new Error("The release is no longer current.");
    const lines = historyLines(root), { rows, repair } = timeline(root, boundary, lines);
    const last = rows.at(-1), decision = promotion(boundary, last);
    if (!last || repair || (expectedMiss !== undefined && expectedMiss !== last.record) ||
        (boundary.scope === "rehearsal" && !expectedMiss) || decision.state !== "held" || decision.reason !== "missed")
      throw new Error("A current, unresolved miss is required to open a recovery action.");
    const previous = lines.filter(l => l.data.act === "outcome_promotion" && l.data.boundary_sha256 === boundary.boundary_sha256 &&
      l.data.miss_record === last.record);
    const now = new Date(), hold = previous[0]?.id ?? newShipId(now);
    const data = holdData(boundary, last, hold, subject);
    const approved = requireActivation(lines, boundary, subject);
    if (lines.indexOf(approved) >= lines.findIndex(row => row.id === last.record))
      throw new Error("The observation preceded its authorization.");
    if (previous.length > 1 || (previous[0] && !isDeepStrictEqual(previous[0].data, data)))
      throw new Error("A different intervention is already pending on this miss.");
    if (!current()) throw new Error("The installation changed before the hold.");
    if (!previous.length) appendShip(root, { id: hold, at: now.toISOString(), kind: "deliver",
      by: null, commit: subject.commit, target: boundary.target, environment: boundary.environment, data });
    return { hold, miss: last.record, action_sha256: data.action_sha256 };
  });
}

// Only the machine owner may authorize a bound, local rehearsal adjustment.
// The ordinary reference flow never confers permission to apply an effect.
export function authorizeWriterAdjustment(root: string, boundary: OutcomeBoundary, commit: string,
    claim: OutcomeRepair, adjustment: RehearsalAdjustment, current: () => boolean): RecoveryAuthority {
  if (sessionProblem() || boundary.scope !== "rehearsal" || !["preview", "staging"].includes(boundary.environment) ||
      boundary.predecessor || !validRepair(claim) || claim.from_move !== undefined ||
      claim.by !== "owner" || claim.by === boundary.expectation.owner || !current())
    throw new Error("Only the current owner may acknowledge this protected local rehearsal adjustment.");
  const subject = writerSubject(boundary, commit, adjustment);
  const lines = historyLines(root);
  requireActivation(lines, boundary, subject);
  const snap = () => timeline(root, boundary);
  const issue = snap();
  if (issue.rows.at(-1)?.record !== claim.miss || issue.rows.at(-1)?.state !== "missed")
    throw new Error("The missed observation has changed.");
  if (!issue.hold) recordOutcomeHold(root, boundary, subject, current, claim.miss);
  const { hold, rows } = snap();
  if (!hold || rows.at(-1)?.record !== claim.miss || !isDeepStrictEqual(hold.data.subject, subject) ||
      typeof hold.data.action_sha256 !== "string" || !current())
    throw new Error("The recorded rehearsal refusal does not cover this adjustment.");
  return { hold: hold.id, actor: claim.by, at: hold.at, id: claim.reference,
    action_sha256: hold.data.action_sha256, current };
}

function independentRecovery(lines: ReadLine[], boundary: OutcomeBoundary, hold: ReadLine, actor: string) {
  const approved = requireActivation(lines, boundary, hold.data.subject as RecoverySubject);
  return actor !== boundary.expectation.owner &&
    (boundary.scope === "rehearsal" ? actor === "owner" : actor !== approved.by);
}

function incidentToRepair(boundary: OutcomeBoundary, last?: OutcomeSample) {
  if (last) return last.state === "missed"
    ? { miss: last.record, miss_sha256: last.sha256, opened_at: last.admitted_at, from_move: undefined } : undefined;
  const prior = boundary.predecessor;
  if (!prior || prior.release_sha256 === boundary.release_sha256) return undefined;
  return { miss: prior.miss, miss_sha256: prior.miss_sha256, opened_at: prior.opened_at, from_move: prior.move };
}

/** Reopen prior observer messages using the same trusted agreement. Sorting by
 * date would permit a delayed observation to rewrite the order of installations.
 * Read only the journal prefix available when the new move began. */
export function outcomePredecessor(root: string, site: Pick<OutcomeSite, "scope" | "repository" | "target" |
    "environment" | "goal_sha256" | "expectation_sha256" | "observer"> &
    { agreement: OutcomeExpectation; before_move?: string }): OutcomePredecessor | undefined {
  const all = historyLines(root);
  const stop = site.before_move === undefined ? all.length : all.findIndex(l => l.kind === "program" && l.id === site.before_move);
  if (stop < 0 || (stop < all.length && (all[stop]!.data.end !== "started" || all[stop]!.data.reverse !== false ||
      all[stop]!.target !== site.target || all[stop]!.environment !== site.environment)))
    throw new Error("Cannot locate the original program dispatch.");
  const groups = new Map<string, OutcomeBoundary>();
  const moves = new Set<string>(), seen = new Set<string>();
  let active: string | undefined;
  for (let i = 0; i < stop; i++) {
    const line = all[i]!, d = line.data;
    if (line.kind !== "journey" || (d.act !== "outcome_window" && d.act !== "outcome_repair") ||
        line.target !== site.target || line.environment !== site.environment || d.scope !== site.scope ||
        d.expectation_sha256 !== site.expectation_sha256) continue;
    if (!isRecord(d.site)) throw new Error("An earlier outcome lacks signed installation evidence.");
    const prior = outcomeBoundary(d.site as unknown as OutcomeSite, site.agreement);
    if (prior.repository !== site.repository || prior.observer !== site.observer || prior.target !== site.target ||
        prior.environment !== site.environment || prior.goal_sha256 !== site.goal_sha256 || prior.scope !== site.scope ||
        prior.boundary_sha256 !== d.boundary_sha256 || seen.has(line.id))
      throw new Error("An earlier outcome belongs to a different or ambiguous installation.");
    seen.add(line.id);
    if (active !== prior.boundary_sha256) {
      if (moves.has(prior.move)) throw new Error("An earlier installation was reopened after its replacement.");
      moves.add(prior.move);
      active = prior.boundary_sha256;
      groups.set(active, prior);
    }
  }
  let unresolved: OutcomePredecessor | undefined;
  // Replay the original prefix, including activation, hold and effect records.
  // Window and note rows alone cannot establish an authorized adjustment.
  const prefix = all.slice(0, stop);
  for (const boundary of groups.values()) {
    if (!isDeepStrictEqual(withoutPermit(boundary.predecessor), unresolved))
      throw new Error("The replacement history lost a missed outcome.");
    const { rows, hold, effect } = timeline(root, boundary, prefix);
    if (hold && !effect) throw new Error("Reconcile the original adjustment before replacing the installation.");
    const latest = rows.at(-1);
    if (!latest) continue; // An empty installation or a reference alone closes nothing.
    unresolved = latest.state === "missed" ? {
      move: boundary.move, boundary_sha256: boundary.boundary_sha256, installation_sha256: boundary.installation_sha256,
      composite_sha256: boundary.composite_sha256, release_sha256: boundary.release_sha256,
      miss: latest.record, miss_sha256: latest.sha256, opened_at: latest.admitted_at,
    } : undefined;
  }
  return unresolved;
}

// Do not let another miss erase an authorized but unresolved correction.
// A manual reference has no effect to reconcile. Older offline simulations
// allow the settlement and the first sample to share a clock tick.
function requireEffectWindow(boundary: OutcomeBoundary, last: OutcomeSample | undefined, item: OutcomeSample,
    hold?: ReadLine, effect?: ReadLine) {
  if (last?.state !== "missed" || !hold) return;
  const start = instant(item.report.started_at);
  if (boundary.scope === "rehearsal" ? !effect || start <= instant(effect.at)
      : item.state === "met" && (!effect || start < instant(effect.at)))
    throw new Error("A fresh window must follow the confirmed repair effect.");
}

/** The signed miss itself opens the incident. Losing a required repair note
 * invalidates any observation that depended on it. */
function timeline(root: string, boundary: OutcomeBoundary, lines = historyLines(root)) {
  if (outcomeBoundary(boundary, boundary.expectation).boundary_sha256 !== boundary.boundary_sha256)
    throw new Error("The outcome boundary changed.");
  const rows: OutcomeSample[] = [], site = siteOf(boundary);
  const ids = new Set<string>();
  let origin: OutcomeSample | undefined, miss: OutcomeSample | undefined, repair: RepairNote | undefined;
  let inheritedRepair: RepairNote | undefined;
  let hold: ReadLine | undefined, effect: ReadLine | undefined;
  for (const l of lines) {
    if (!["outcome_window", "outcome_repair", "outcome_promotion", "outcome_repair_effect"].includes(String(l.data.act))) continue;
    if (l.data.boundary_sha256 !== boundary.boundary_sha256) {
      // A fresh installation needs a new authorized move. It cannot reset
      // generation one or detach a prior miss from the same move.
      if (l.data.move === boundary.move && l.target === boundary.target && l.environment === boundary.environment &&
          l.data.scope === boundary.scope) throw new Error("The signed move already belongs to another outcome boundary.");
      continue;
    }
    const last = rows.at(-1);
    if (ids.has(l.id) || !id(l.id) || l.target !== boundary.target || l.environment !== boundary.environment ||
        l.data.move !== boundary.move || l.data.scope !== boundary.scope)
      throw new Error("The outcome history is inconsistent.");
    ids.add(l.id);
    if (l.data.act === "outcome_promotion") {
      const subject = l.data.subject as RecoverySubject;
      if (!last || hold || repair || !isRecord(subject) || l.by !== null || l.kind !== "deliver" ||
          l.commit !== subject.commit || instant(l.at) < instant(last.admitted_at) ||
          instant(l.at) >= instant(last.report.ended_at) + boundary.max_age_s * 1000 ||
          !isDeepStrictEqual(l.data, holdData(boundary, last, l.id, subject)))
        throw new Error("The promotion hold differs from its signed observation.");
      const approved = requireActivation(lines, boundary, subject);
      if (lines.indexOf(approved) >= lines.findIndex(row => row.id === last.record))
        throw new Error("The observation preceded its authorization.");
      hold = l;
      continue;
    }
    if (l.data.act === "outcome_repair_effect") {
      if (l.kind !== "journey" || effect || !hold || !repair || !last || last.state !== "missed" ||
          l.data.repair_record !== repair.record || l.data.action_sha256 !== hold.data.action_sha256 ||
          l.by !== repair.by || l.commit !== hold.commit || l.data.status !== "observed" ||
          instant(l.at) < instant(repair.reported_at)) throw new Error("Unconfirmed recovery effect.");
      effect = l;
      continue;
    }
    if (l.kind !== "journey" || l.commit !== null || l.data.expectation_sha256 !== boundary.expectation_sha256 ||
        ((l.data.site !== undefined || boundary.predecessor) && !isDeepStrictEqual(l.data.site, site)))
      throw new Error("The outcome history is inconsistent.");
    if (l.data.act === "outcome_repair") {
      const issue = incidentToRepair(boundary, last);
      if ((boundary.scope === "offline_simulation" && !hold) || !issue || repair || l.data.from_move !== issue.from_move ||
          l.data.miss !== issue.miss || l.data.miss_sha256 !== issue.miss_sha256 || l.data.owner !== boundary.expectation.owner ||
          l.data.installation_sha256 !== boundary.installation_sha256 || instant(l.at) < instant(issue.opened_at) ||
          instant(l.at) < instant(boundary.deployed_at) || typeof l.by !== "string" || typeof l.data.reference !== "string")
        throw new Error("The repair does not match the latest missed outcome.");
      if (hold && (l.data.promotion !== hold.id || l.data.action_sha256 !== hold.data.action_sha256 ||
          !id(l.data.authority_id) || l.data.authority_id !== l.data.reference ||
          instant(l.data.authority_at) < instant(hold.at) || instant(l.data.authority_at) > instant(l.at) ||
          !independentRecovery(lines, boundary, hold, l.by)))
        throw new Error("The repair is missing its independent authorization.");
      if (!hold && [l.data.promotion, l.data.action_sha256, l.data.authority_id, l.data.authority_at].some(v => v !== undefined))
        throw new Error("A repair authorization has no promotion hold.");
      repair = { record: l.id, miss: issue.miss, reference: l.data.reference, by: l.by, reported_at: l.at,
        ...(issue.from_move ? { from_move: issue.from_move } : {}), ...(l.data.allowed_by !== undefined ? { allowed_by: l.data.allowed_by as string } : {}) };
      if (!validRepair(repair)) throw new Error("The reported repair is invalid.");
      if (issue.from_move) inheritedRepair = repair;
      continue;
    }
    const item = sample(boundary, l.data.report, l.id, l.at);
    const needed = last ? last.state === "missed" : !!boundary.predecessor;
    if (l.by !== null || l.data.sha256 !== item.sha256 || l.data.state !== item.state ||
        l.data.previous !== (last?.record ?? null) || l.data.repair_record !== (needed ? repair?.record : undefined))
      throw new Error("The outcome history is inconsistent.");
    follows(last, item, boundary, repair);
    requireEffectWindow(boundary, last, item, hold, effect);
    if (l.data.effect_record !== (last?.state === "missed" ? effect?.id : undefined))
      throw new Error("The recovery window needs a confirmed correction first.");
    if (item.state === "missed") {
      if (last?.state !== "missed") origin = item;
      miss = item;
      repair = undefined;
      hold = effect = undefined;
    }
    rows.push(item);
  }
  return { rows, origin, miss, repair, inheritedRepair, hold, effect };
}

export function outcomeHistory(root: string, boundary: OutcomeBoundary): OutcomeSample[] {
  return timeline(root, boundary).rows;
}

/** The caller authenticates an archived goal and installation. Historical
 * evidence must never be shaped like a live measurement or promotion gate. */
export function historicalMeasurementView(root: string, boundary: OutcomeBoundary) {
  if (boundary.scope === "offline_simulation") throw new Error("Offline simulations have no installed goal history.");
  const lines = historyLines(root);
  const { rows } = timeline(root, boundary, lines);
  const notes = lines.filter(l => l.kind === "journey" && l.data.boundary_sha256 === boundary.boundary_sha256 &&
    (l.data.act === "outcome_window" || l.data.act === "outcome_repair"));
  const now = Date.now();
  if (!rows.length || notes.some(l => !isDeepStrictEqual(l.data.site, siteOf(boundary)) || instant(l.at) > now))
    throw new Error("The archived installation has no confirmed history.");
  const repairs = notes.filter(l => l.data.act === "outcome_repair").map(l => ({
    record: l.id, reported_at: l.at, reference: l.data.reference, by: l.by, miss: l.data.miss,
    allowed_by: l.data.allowed_by ?? "not recorded",
    miss_sha256: l.data.miss_sha256, ...(l.data.from_move ? { from_move: l.data.from_move } : {}),
  }));
  return { historical: true as const, current: false as const, boundary, history: rows, repairs };
}

/** An operator supplies a reference, never a success verdict or dispatch.
 * Only an independent later window can report that the target was met again. */
export function reportOutcomeRepair(root: string, boundary: OutcomeBoundary, claim: OutcomeRepair, current: () => boolean,
    authority?: RecoveryAuthority) {
  if (sessionProblem() || !validRepair(claim) || (boundary.scope === "offline_simulation" && !authority))
    throw new Error("Name the operator and a short repair reference for an installed goal.");
  return withGate(shipFile(root) + ".gate", () => {
    if (!current()) throw new Error("The release is no longer current.");
    const lines = historyLines(root);
    const { rows, repair, hold } = timeline(root, boundary, lines);
    const issue = incidentToRepair(boundary, rows.at(-1));
    if (!issue || issue.miss !== claim.miss || issue.from_move !== claim.from_move)
      throw new Error("Use the exact latest missed outcome record for this deployment.");
    if (hold || authority) {
      if (!hold || !authority || authority.hold !== hold.id || authority.id !== claim.reference ||
          authority.actor !== claim.by || !independentRecovery(lines, boundary, hold, authority.actor) ||
          authority.action_sha256 !== hold.data.action_sha256 || instant(authority.at) < instant(hold.at) ||
          instant(authority.at) > Date.now() || !authority.current())
        throw new Error("A current independent operator decision on this exact hold is required.");
      if (repair && lines.find(l => l.id === repair.record)?.data.authority_at !== authority.at)
        throw new Error("A different authority already recorded a repair.");
    }
    if (repair) {
      if (repair.reference === claim.reference && repair.by === claim.by && repair.allowed_by === claim.allowed_by) return repair;
      throw new Error("A different repair is already recorded for this miss.");
    }
    const at = new Date();
    if (at.getTime() < Math.max(instant(issue.opened_at), instant(boundary.deployed_at)) || !current()) throw new Error("The installation changed during observation.");
    if (authority && !authority.current()) throw new Error("The recovery authorization is no longer current.");
    const record = newShipId(at), reported_at = at.toISOString();
    appendShip(root, { id: record, kind: "journey", at: reported_at, target: boundary.target,
      environment: boundary.environment, commit: null, by: claim.by, data: {
        act: "outcome_repair", boundary_sha256: boundary.boundary_sha256, scope: boundary.scope,
        expectation_sha256: boundary.expectation_sha256, move: boundary.move, installation_sha256: boundary.installation_sha256,
        owner: boundary.expectation.owner, reference: claim.reference, miss: issue.miss, miss_sha256: issue.miss_sha256,
        ...(claim.allowed_by ? { allowed_by: claim.allowed_by } : {}),
        site: siteOf(boundary), ...(claim.from_move ? { from_move: claim.from_move } : {}),
        ...(authority ? { promotion: authority.hold, authority_id: authority.id, authority_at: authority.at,
          action_sha256: authority.action_sha256 } : {}),
      } });
    return { record, reported_at, miss: issue.miss, reference: claim.reference, by: claim.by, ...(claim.from_move ? { from_move: claim.from_move } : {}),
      ...(claim.allowed_by ? { allowed_by: claim.allowed_by } : {}) };
  });
}

function appliedEffect(hold: string, action_sha256: string, line: { id: string; at: string }): AppliedOutcomeEffect {
  return { state: "applied", hold, action_sha256, record: line.id, observed_at: line.at };
}

/** Existing local simulations supply their own independent authority. */
export function applyLocalOutcomeRepair(root: string, boundary: OutcomeBoundary, authority: RecoveryAuthority,
    current: () => boolean, adapter: LocalOutcomeAdapter) {
  return localRepair(root, boundary, current, adapter, { authority }).record;
}

/** Reopen an existing owner decision only. Neither mode creates an approval
 * or a repair note. Reconciliation can attest a prior commit, never issue it. */
export function applyWriterAdjustment(root: string, boundary: OutcomeBoundary, commit: string, current: () => boolean,
    request: ProgramAdjustmentRequest, adapter: LocalOutcomeAdapter, mode: "apply" | "reconcile") {
  if (boundary.scope !== "rehearsal" || boundary.predecessor || boundary.boundary_sha256 !== request.boundary_sha256 ||
      boundary.expectation_sha256 !== request.expectation_sha256 || (mode !== "apply" && mode !== "reconcile"))
    throw new Error("The adjustment does not match the approved local rehearsal.");
  return localRepair(root, boundary, current, adapter, { request, commit, mode });
}

/** A local adapter must atomically compare its expected state and store
 * this action ID with the effect. Read it before retrying a lost reply.
 * Neither a successful write nor its readback is an outcome observation. */
function localRepair(root: string, boundary: OutcomeBoundary, current: () => boolean, adapter: LocalOutcomeAdapter,
    source: { authority: RecoveryAuthority } |
      { request: ProgramAdjustmentRequest; commit: string; mode: "apply" | "reconcile" }): AppliedOutcomeEffect {
  if (sessionProblem() || (boundary.scope !== "offline_simulation" && boundary.scope !== "rehearsal") ||
      (boundary.environment !== "staging" && !(boundary.scope === "rehearsal" && boundary.environment === "preview")))
    throw new Error("A protected local rehearsal or staging simulation is required.");
  return withGate(shipFile(root) + ".gate", () => {
    const lines = historyLines(root);
    const { rows, repair, hold, effect } = timeline(root, boundary, lines);
    const last = rows.at(-1);
    if (!last || last.state !== "missed" || !repair || !hold || typeof hold.data.action_sha256 !== "string")
      throw new Error("The intervention does not have current authority.");
    let authority: RecoveryAuthority;
    if ("request" in source) {
      const { request, commit } = source;
      if (request.miss !== last.record || request.repair !== repair.record || request.reference !== repair.reference ||
          !isDeepStrictEqual(hold.data.subject, writerSubject(boundary, commit, request.adjustment)))
        throw new Error("The signed correction or original miss changed.");
      authority = { hold: hold.id, id: request.reference, actor: "owner", at: hold.at,
        action_sha256: hold.data.action_sha256, current: () => request.current() };
    } else authority = source.authority;
    const action = authority.action_sha256;
    const canAct = () => current() === true && authority.current() === true;
    if (hold.id !== authority.hold ||
        hold.data.action_sha256 !== action || (hold.data.subject as RecoverySubject).adjustment_sha256 !== adapter.adjustment_sha256 ||
        repair.reference !== authority.id || repair.by !== authority.actor ||
        lines.find(l => l.id === repair.record)?.data.authority_at !== authority.at || !canAct())
      throw new Error("The intervention does not have current authority.");
    requireActivation(lines, boundary, hold.data.subject as RecoverySubject);
    const stillHeld = () => {
      // Reopening all writer grants and installed bytes can take time. Check
      // the window last, immediately before the adapter's conditional write.
      if (!canAct()) return false;
      const decision = promotion(boundary, last);
      // A miss holds a release however old it is, but only one still inside its window authorizes a write.
      return decision.state === "held" && decision.reason === "missed" && Date.now() >= instant(repair.reported_at) &&
        Date.now() < instant(last.report.ended_at) + boundary.max_age_s * 1000;
    };
    let writing = false;
    const binding: LocalOutcomeBinding = Object.freeze({ action_sha256: action, hold: hold.id, miss: last.record,
      repair: repair.record, reference: repair.reference, current: () => writing && stillHeld() });
    const state = adapter.read(action, binding);
    if (effect) {
      if (state !== "applied" || instant(effect.at) > Date.now() || !canAct())
        throw new Error("The previous recovery effect no longer matches.");
      return appliedEffect(hold.id, action, effect);
    }
    if (state !== "pending" && state !== "applied") throw new Error("Recovery state or authority changed.");
    if ("mode" in source && (source.mode === "reconcile") !== (state === "applied"))
      throw new Error("Reopen the original adjustment and check whether it was already applied.");
    if (state === "pending") {
      if (!adapter.applyOnce || !stillHeld()) throw new Error("Recovery state or authority changed.");
      writing = true;
      try { adapter.applyOnce(action, binding); }
      finally { writing = false; }
    }
    // A retry may observe the earlier commit after the negative window
    // expired. Reconcile only that exact effect, never start another write.
    if (adapter.read(action, binding) !== "applied" || Date.now() < instant(repair.reported_at) || !canAct())
      throw new Error("The recovery effect is unconfirmed. Reconcile the original action.");
    const at = new Date(), record = newShipId(at);
    const observed = appendShip(root, { id: record, at: at.toISOString(), kind: "journey", commit: hold.commit,
      target: boundary.target, environment: boundary.environment, by: repair.by, data: {
        act: "outcome_repair_effect", status: "observed", scope: boundary.scope, move: boundary.move,
        boundary_sha256: boundary.boundary_sha256, action_sha256: action, repair_record: repair.record,
      } });
    return appliedEffect(hold.id, action, observed);
  });
}

export function admitOutcome(root: string, boundary: OutcomeBoundary, report: unknown, current: () => boolean,
    reserveWindow?: (sample: OutcomeSample) => boolean): OutcomeSample {
  return withGate(shipFile(root) + ".gate", () => {
    if (!current()) throw new Error("The release is no longer current.");
    const { rows, repair, hold, effect } = timeline(root, boundary);
    const previous = rows.at(-1);
    // An exact retry can reconcile the Hub receipt after the window expired.
    // It has no new admission time and can never refresh promotion evidence.
    if (reserveWindow && boundary.scope === "rehearsal" && previous && isDeepStrictEqual(previous.report, report)) {
      if (!reserveWindow(previous) || !current()) throw new Error("The observation receipt is unconfirmed.");
      return previous;
    }
    const now = new Date(), item = sample(boundary, report, newShipId(now), now.toISOString());
    if (previous?.sha256 === item.sha256) return previous;
    follows(previous, item, boundary, repair);
    requireEffectWindow(boundary, previous, item, hold, effect);
    if (!current()) throw new Error("The installation changed during observation.");
    // Persist uncertainty before the durable journal append, under the same
    // serialization as follows(). An interrupted write hides the older result.
    if (reserveWindow && (boundary.scope !== "rehearsal" || !reserveWindow(item) || !current()))
      throw new Error("The observation receipt is unconfirmed.");
    appendShip(root, { id: item.record, kind: "journey", at: item.admitted_at, target: boundary.target,
      environment: boundary.environment, by: null, commit: null, data: {
        act: "outcome_window", scope: boundary.scope, boundary_sha256: boundary.boundary_sha256,
        expectation_sha256: boundary.expectation_sha256, move: boundary.move, sha256: item.sha256,
        previous: previous?.record ?? null, state: item.state, report: item.report,
        ...(previous?.state === "missed" && effect ? { effect_record: effect.id } : {}),
        ...(boundary.scope === "offline_simulation" ? {} : { site: siteOf(boundary) }),
        ...((previous ? previous.state === "missed" : boundary.predecessor) && repair ? { repair_record: repair.record } : {}),
      } });
    return item;
  });
}

/** The Hub receives only the scope and the readings needed for an operator decision. */
export interface OutcomeTiming {
  deployed_at: string;
  admitted_at: string;
  goal_opened_at?: string;
  first_met_at?: string;
  first_restored_at?: string;
}
export type OutcomeMeasurement = Pick<OutcomeBoundary, "goal_sha256" | "expectation_sha256" | "composite_sha256" |
  "release_sha256" | "installation_sha256" | "boundary_sha256" | "move" | "environment" | "target"> &
  Pick<OutcomeReport, "started_at" | "ended_at" | "observed_at" | "generation" | "samples" | "value"> &
  Pick<OutcomeSample, "record" | "sha256"> & {
    scope: "deployment" | "rehearsal"; expires_at: string; prior_misses: number; incident?: OutcomeIncident; timing: OutcomeTiming;
  };

export function measurementView(root: string, boundary: OutcomeBoundary, goalOpenedAt?: string): {
  boundary: OutcomeBoundary; next_generation: number;
  replacement?: OutcomeReplacement;
  observation: "pending" | "met" | "missed" | "stale"; measurement?: OutcomeMeasurement;
} {
  if (boundary.scope === "offline_simulation") throw new Error("Simulation data cannot establish the outcome of a deployment.");
  const { rows: history, origin, miss, repair, inheritedRepair, hold, effect } = timeline(root, boundary);
  const latest = history.at(-1), first = history[0];
  const now = Date.now();
  if ((repair && now < instant(repair.reported_at)) || (effect && now < instant(effect.at)))
    throw new Error("The repair report or effect is in the future.");
  const publicNote = ({ record, reported_at, reference, by, allowed_by }: RepairNote) =>
    ({ record, reported_at, reference, by, ...(allowed_by ? { allowed_by } : {}) });
  const source = boundary.predecessor;
  const replacement: OutcomeReplacement | undefined = source && {
    source, scope: boundary.scope === "deployment" ? "deployment" : "rehearsal", goal_sha256: boundary.goal_sha256, expectation_sha256: boundary.expectation_sha256,
    move: boundary.move, composite_sha256: boundary.composite_sha256, release_sha256: boundary.release_sha256,
    target: boundary.target, environment: boundary.environment, deployed_at: boundary.deployed_at,
    installation_sha256: boundary.installation_sha256, boundary_sha256: boundary.boundary_sha256,
    state: first ? first.state === "missed" ? "missed_again" : "restored" : inheritedRepair ? "awaiting_observation" : "awaiting_reference",
    ...(inheritedRepair ? { repair: publicNote(inheritedRepair) } : {}),
    ...(first ? { first_window: { record: first.record, sha256: first.sha256, started_at: first.report.started_at,
      admitted_at: first.admitted_at, state: first.state } } : {}),
  };
  if (!latest) return { boundary, observation: "pending", next_generation: 1, ...(replacement ? { replacement } : {}) };
  const read = latest.report, expires = instant(read.ended_at) + boundary.max_age_s * 1000;
  if (now < instant(latest.admitted_at)) throw new Error("The deployment clock is behind its latest observation.");
  const { scope, move, target, environment, goal_sha256, expectation_sha256, composite_sha256,
    release_sha256, installation_sha256, boundary_sha256 } = boundary;
  const { started_at, ended_at, observed_at, generation, samples, value } = read;
  const { record, sha256 } = latest;
  // Measure when the journal first accepted a qualifying observation for
  // this exact installation. Later polling and renewed proof do not move it.
  const firstMet = history.find(row => row.state === "met");
  const firstRestored = miss && repair && latest.state === "met"
    ? history.find(row => row.state === "met" && row.report.generation > miss.report.generation) : undefined;
  const timing: OutcomeTiming = { deployed_at: boundary.deployed_at, admitted_at: latest.admitted_at,
    ...(goalOpenedAt && instant(goalOpenedAt) <= instant(boundary.deployed_at) ? { goal_opened_at: goalOpenedAt } : {}),
    ...(firstMet ? { first_met_at: firstMet.admitted_at } : {}),
    ...(firstRestored ? { first_restored_at: firstRestored.admitted_at } : {}) };
  const point = (row: OutcomeSample) => ({ record: row.record, sha256: row.sha256, admitted_at: row.admitted_at, generation: row.report.generation });
  const adjustment: OutcomeRepairEffect | undefined = hold && repair && typeof hold.data.action_sha256 === "string"
    ? effect ? appliedEffect(hold.id, hold.data.action_sha256, effect) :
      { state: "awaiting_effect", hold: hold.id, action_sha256: hold.data.action_sha256 }
    : undefined;
  const incident: OutcomeIncident | undefined = miss && {
    miss: miss.record, miss_sha256: miss.sha256, opened_at: miss.admitted_at,
    state: latest.state === "met" ? "target_restored" : repair ? "awaiting_observation" : "open",
    ...(origin && origin !== miss ? { origin: point(origin) } : {}),
    ...(repair ? { repair: publicNote(repair) } : {}),
    ...(adjustment ? { effect: adjustment } : {}),
    ...(firstRestored ? { restored_by: firstRestored.record, restored: { ...point(firstRestored), started_at: firstRestored.report.started_at } } : {}),
  };
  return {
    boundary, next_generation: generation + 1, observation: now >= expires && latest.state !== "missed" ? "stale" : latest.state,
    ...(replacement ? { replacement } : {}),
    measurement: { scope, move, target, environment, goal_sha256, expectation_sha256, composite_sha256, release_sha256,
      installation_sha256, boundary_sha256, started_at, ended_at, observed_at, generation, samples, value,
      record, sha256, timing, ...(incident ? { incident } : {}), expires_at: new Date(expires).toISOString(), prior_misses: history.slice(0, -1).filter(r => r.state === "missed").length },
  };
}

/** Guard numbers are what the organisation will not trade for any one change's own target.
 * They are declared in a JSON file the operator names in LOKI_GUARD_NUMBERS:
 * {"guards":[{"name","owner","url","field","direction":"max"|"min","limit","unit"?,"token_env"?}]}
 * Each source is read with GET for the change window (?start=&end=) and answers the number and the same start and end. */
export interface GuardNumber {
  name: string; owner: string; url: string; field: string; direction: "max" | "min"; limit: number; unit?: string;
  token_env?: string;
}
export interface GuardReading {
  name: string; owner: string; direction: "max" | "min"; limit: number; unit?: string; source: string;
  value: number | null; state: "within" | "breached" | "unknown"; read_at: string; note: string;
}
export interface GuardWindow {
  record: string; started_at: string; ended_at: string;
  guards: GuardReading[];
  /** Guards an earlier window of this same installation breached. A later window does not remove them. */
  earlier_breaches: Array<{ record: string; name: string; owner: string }>;
  /** Set when guards are declared and could not be read at all, or the readings could not be kept. */
  problem?: string;
}

const oneLine = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && !/[\x00-\x1f\x7f-\x9f]/.test(v);
const secure = (url: URL, token: boolean) => (url.protocol === "https:" || (!token && url.protocol === "http:")) && !url.username && !url.password;

function declaredGuards(env: NodeJS.ProcessEnv): GuardNumber[] {
  const file = env["LOKI_GUARD_NUMBERS"];
  if (!file) return [];
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  const list = isRecord(raw) ? raw["guards"] : undefined;
  if (!Array.isArray(list) || !list.length) throw new Error("no guards listed");
  const names = new Set<string>();
  return list.map((g: unknown) => {
    if (!isRecord(g) || Object.keys(g).some(k => !["name", "owner", "url", "field", "direction", "limit", "unit", "token_env"].includes(k)) ||
        !oneLine(g.name) || !oneLine(g.owner) || !oneLine(g.field) || !oneLine(g.url) || names.has(g.name) ||
        (g.direction !== "max" && g.direction !== "min") || typeof g.limit !== "number" || !Number.isFinite(g.limit) ||
        (g.unit !== undefined && !oneLine(g.unit)) || (g.token_env !== undefined && !oneLine(g.token_env)) ||
        !secure(new URL(g.url), g.token_env !== undefined))
      throw new Error("invalid guard");
    names.add(g.name);
    return g as unknown as GuardNumber;
  });
}

async function readGuard(g: GuardNumber, started_at: string, ended_at: string, env: NodeJS.ProcessEnv): Promise<GuardReading> {
  const url = new URL(g.url);
  url.searchParams.set("start", started_at);
  url.searchParams.set("end", ended_at);
  const base = { name: g.name, owner: g.owner, direction: g.direction, limit: g.limit,
    ...(g.unit ? { unit: g.unit } : {}), source: url.host };
  const answer = (value: number | null, state: GuardReading["state"], note: string): GuardReading =>
    ({ ...base, value, state, read_at: new Date().toISOString(), note });
  const token = g.token_env ? env[g.token_env] : undefined;
  if (g.token_env && !token) return answer(null, "unknown", "the named token is not set");
  try {
    const r = await fetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return answer(null, "unknown", `the source answered ${r.status}`);
    const body: unknown = await r.json();
    let v = body;
    for (const k of g.field.split(".")) v = isRecord(v) ? v[k] : undefined;
    if (typeof v !== "number" || !Number.isFinite(v)) return answer(null, "unknown", "the source gave no number");
    const covers = isRecord(body) && body["start"] === started_at && body["end"] === ended_at;
    const note = covers ? "" : "the source did not confirm it covers this window";
    // Over the limit is raised even without that confirmation. Inside it is not accepted without it.
    if (g.direction === "max" ? v > g.limit : v < g.limit) return answer(v, "breached", note);
    return answer(v, covers ? "within" : "unknown", note);
  } catch {
    return answer(null, "unknown", "the source could not be read");
  }
}

/** The guard readings beside one admitted window of a deployment. Recorded readings are kept; only missing or unknown
 * ones are read again. Null when there is nothing declared and nothing recorded, and for anything that is not a deployment. */
export async function guardWindow(root: string, boundary: OutcomeBoundary,
    window: { record: string; started_at: string; ended_at: string }, env: NodeJS.ProcessEnv): Promise<GuardWindow | null> {
  if (boundary.scope !== "deployment") return null;
  const { record, started_at, ended_at } = window;
  const recorded = () => {
    const kept = new Map<string, GuardReading>(), earlier = new Map<string, GuardWindow["earlier_breaches"][number]>();
    for (const l of historyLines(root)) {
      if (l.kind !== "journey" || l.data.act !== "guard_window" || l.data.boundary_sha256 !== boundary.boundary_sha256 ||
          !Array.isArray(l.data.guards)) continue;
      for (const g of l.data.guards as GuardReading[]) {
        if (l.data.window_record !== record) {
          if (g.state === "breached") earlier.set(`${String(l.data.window_record)}\n${g.name}`,
            { record: String(l.data.window_record), name: g.name, owner: g.owner });
        } else if (g.state === "breached" || (l.trusted && kept.get(g.name)?.state !== "breached")) kept.set(g.name, g);
      }
    }
    return { kept, earlier_breaches: [...earlier.values()] };
  };
  let { kept, earlier_breaches } = recorded();
  const view = (problem?: string): GuardWindow | null => kept.size || earlier_breaches.length || problem
    ? { record, started_at, ended_at, guards: [...kept.values()], earlier_breaches, ...(problem ? { problem } : {}) } : null;
  let declared: GuardNumber[];
  try { declared = declaredGuards(env); }
  catch { return view("Guard numbers are declared in LOKI_GUARD_NUMBERS and could not be read. Their state is unknown."); }
  const due = declared.filter(g => (kept.get(g.name)?.state ?? "unknown") === "unknown");
  if (!due.length) return view();
  const read = await Promise.all(due.map(g => readGuard(g, started_at, ended_at, env)));
  try {
    withGate(shipFile(root) + ".gate", () => {
      const now = new Date();
      appendShip(root, { id: newShipId(now), kind: "journey", at: now.toISOString(), target: boundary.target,
        environment: boundary.environment, by: null, commit: null, data: { act: "guard_window",
          boundary_sha256: boundary.boundary_sha256, move: boundary.move, window_record: record, started_at, ended_at, guards: read } });
    });
  } catch {
    for (const g of read) if (kept.get(g.name)?.state !== "breached") kept.set(g.name, g);
    return view("The guard readings could not be kept in the deployment record.");
  }
  ({ kept, earlier_breaches } = recorded());
  // A machine that cannot verify its own new record still shows what it just read.
  for (const g of read) if (!kept.has(g.name)) kept.set(g.name, g);
  return view();
}

/** False whenever a guard is breached or unknown: a met local target does not answer for it. */
export const guardsClear = (w: GuardWindow | null): boolean =>
  w === null || (!w.problem && !w.earlier_breaches.length && w.guards.every(g => g.state === "within"));

export function guardLines(w: GuardWindow | null): string[] {
  if (!w) return [];
  const unit = (g: GuardReading) => g.unit ? ` ${g.unit}` : "";
  return [
    `Organisation guard numbers for ${w.started_at} to ${w.ended_at}:`,
    ...w.guards.map(g => `${g.name}: ${g.value === null ? "unknown" : g.value + unit(g)}, ${g.direction === "max" ? "at most" : "at least"} ${g.limit}${unit(g)}, ${g.state}${g.note ? ` (${g.note})` : ""}. Source ${g.source}, read ${g.read_at}.`),
    ...w.guards.filter(g => g.state === "breached").map(g => `Raise to ${g.owner}: guard ${g.name} is past its limit. Meeting the change target does not clear it.`),
    ...w.guards.filter(g => g.state === "unknown").map(g => `Raise to ${g.owner}: guard ${g.name} is unknown for this window.`),
    ...w.earlier_breaches.map(b => `Raise to ${b.owner}: guard ${b.name} was past its limit in earlier window ${b.record}.`),
    ...(w.problem ? [w.problem] : []),
    "Guard readings are from the same period as the change. That does not show the change caused them.",
  ];
}
