// Which changes a rolled back build, an incident or a signal belongs to (#772). A build carries every change merged since the build before it, so a change is linked
// to the first production build that held it by git ancestry. A deployment timeline alone cannot establish the cause of a signal.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { maskForModel } from "../util/redact.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import type { AfterDeployEvent, RunOutcome } from "../util/repo_record.ts";
import { pressable, type DeliverStateName, type DeliveryRecord } from "./deliver.ts";
import { placeOf, targetMonitor } from "./environments.ts";
import { readTraceFile, readTraces, traceText, type TraceReading } from "./incident_traces.ts";
import type { TargetSpec } from "./targets.ts";
import { paymentJournalLines, readJourneyReport, reportAdmissionMatches, type ReportPin } from "./journeys.ts";
import { isMove, liveBefore, nowOf, paymentDeployScope, paymentIncidentScope, readShip, readShipJournal, settled, standings, type PaymentIncidentScope, type ReadLine } from "./ledger.ts";

const sha = (s: unknown): s is string => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const holds = (repoDir: string, change: string, build: string): boolean | null => {
  if (!sha(change) || !sha(build)) return null;
  if (change === build) return true;
  const status = safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", change, build]).status;
  return status === 0 ? true : status === 1 ? false : null;
};
const liveBuild = (l: ReadLine): string | null => {
  // Historical attribution has no proof the controller ran this revision at
  // the time of the operator report.
  if (l.data.provider === "gitops") return null;
  const n = nowOf(l);
  return isMove(l) && (l.data["end"] === "accepted" || l.data["end"] === "rolled back") && n?.state === "live" && n.healthy === true && sha(n.commit) ? n.commit : null;
};
const production = (recordDir: string, until = Infinity): ReadLine[] => settled(readShip(recordDir).filter((l) => l.trusted && l.data["rehearsal"] !== true && l.environment === "production" && Date.parse(l.at) <= until));
const deployed = (l: ReadLine, commit: string): boolean => l.kind === "deploy" && l.commit === commit && ["held", "accepted", "rolled back"].includes(String(l.data["end"]));

/** The production build live before this target first received the commit. A missing baseline never proves that every ancestor was new. */
function buildBefore(lines: readonly ReadLine[], target: string | null, commit: string): string | null | undefined {
  const first = lines.findIndex((l) => l.target === target && deployed(l, commit));
  if (first < 0) return undefined;
  const prior = lines.slice(0, first).findLast(l => {
    if (l.target !== target) return false;
    if (l.data.provider === "gitops") return nowOf(l)?.state === "live";
    const build = liveBuild(l);
    return !!build && build !== commit;
  });
  return prior ? liveBuild(prior) : null;
}

const changeOf = (o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">): string | null => o.merge_sha ?? o.final_head ?? o.delivered_head;
export function firstCarried(repoDir: string, shas: readonly string[], build: string, before: string | null | undefined): boolean {
  if (!sha(build)) return false;
  return !before ? shas.includes(build) : shas.some((s) => holds(repoDir, s, build) === true && holds(repoDir, s, before) === false);
}

/** An interrupted, failed or still-held rollback is not a completed outcome. A later acceptance names exactly which rollback finished. */
function completed(lines: readonly ReadLine[], l: ReadLine, i: number): ReadLine | null {
  if (l.kind === "incident") return l;
  if (l.data.provider === "gitops") return null;
  const rollback = (r: ReadLine) => (r.kind === "rollback" || r.kind === "deploy") && r.target === l.target;
  if (rollback(l) && l.data["end"] === "rolled back" && (l.data["rolled_back"] as { ok?: boolean } | null)?.ok === true) return l;
  if (l.kind !== "accept" || l.data["end"] !== "accepted") return null;
  return lines.slice(0, i).findLast((r) => rollback(r) && r.data.provider !== "gitops" && r.id === l.data["accepts"] &&
    r.data["end"] === "held" && (r.data["rolled_back"] as { to?: string } | null)?.to === l.commit) ?? null;
}

/** Link a subsequent revert or overlapping edit only when it was observed in a later healthy build on this same target. */
function followUp(repo: string, later: readonly ReadLine[], target: string | null, prior: string, edit: RunOutcome["later_fix"]): AfterDeployEvent["later_edit"] {
  if (!target || !edit || !sha(edit.sha) || holds(repo, edit.sha, prior) !== false) return;
  for (const l of later) {
    if (l.target !== target || l.data["end"] !== "accepted") continue;
    const build = liveBuild(l);
    if (build && holds(repo, edit.sha, build) === true) return { commit: edit.sha, build, deploy_id: l.id };
  }
  return undefined;
}

/** Rollbacks and incidents of builds that first carried this merged change. A declared incident is evidence of a link, never proof of cause. */
export function afterDeployOf(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head" | "state"> & Partial<Pick<RunOutcome, "later_fix" | "reverted">>): AfterDeployEvent[] {
  const change = changeOf(o);
  if (o.state !== "merged" || !sha(change)) return [];
  const lines = production(recordDir);
  return lines.flatMap((l, i): AfterDeployEvent[] => {
    if (!sha(l.commit)) return [];
    const source = completed(lines, l, i);
    if (!source || !sha(source.commit)) return [];
    const build = source.commit;
    const earlier = lines.slice(0, i + 1);
    const matches = earlier.filter((x) => (source.target === null || x.target === source.target) && deployed(x, build));
    if (source.kind === "incident" && (!source.target || typeof source.data.deploy !== "string" ||
        matches.filter(x => x.id === source.data.deploy && x.environment === source.environment).length !== 1)) return [];
    const target = source.target ?? (new Set(matches.map((m) => m.target)).size === 1 ? matches[0]!.target : null);
    const deploy = target ? matches.findLast((x) => x.target === target && (source.kind === "incident" ? source.data.deploy === x.id : !source.data["rolled_back_deploy"] || source.data["rolled_back_deploy"] === x.id)) : null;
    if (deploy?.data.provider === "gitops") return [];
    const prior = source.kind === "incident" && deploy ? liveBefore(earlier, target!, "production", deploy.id) : null;
    const before = source.kind === "incident" && deploy
      ? (prior && !earlier.some(row => row.id === prior.deploy && row.data.provider === "gitops") ? prior.commit : null)
      : buildBefore(earlier, target, build);
    if (!firstCarried(repoDir, [change], build, before)) return [];
    const event: AfterDeployEvent = { kind: source.kind === "incident" ? "incident" : "rollback", at: l.at, id: l.id, environment: l.environment, target,
      commit: build, change_commit: change, deploy_id: deploy?.id ?? null, link: typeof source.data["link"] === "string" ? source.data["link"] : null };
    const why = source.data["classification"];
    if (event.kind === "rollback") event.classification = why === "policy" || why === "defect" ? why : "unknown";
    const later = lines.slice(i + 1);
    const edit = followUp(repoDir, later, target, build, o.later_fix), revert = followUp(repoDir, later, target, build, o.reverted);
    if (edit) event.later_edit = edit;
    if (revert) event.revert = revert;
    return [event];
  });
}

/** The first signed healthy acceptance in production that contains the landed change. */
export function liveSince(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">, target: string | null = null): { at: string; commit: string; id: string; by: string | null } | null {
  const change = changeOf(o);
  if (!sha(change)) return null;
  for (const l of production(recordDir)) {
    if (l.data["end"] !== "accepted" || (target !== null && l.target !== target)) continue;
    const commit = liveBuild(l);
    if (commit && holds(repoDir, change, commit) === true) return { at: l.at, commit, id: l.id, by: l.by };
  }
  return null;
}

export interface CauseChange { change: string; title: string; pr_url: string; run_id: string | null; state: DeliverStateName; live_at: string | null; undo_step: number | null }
export interface Cause { build: string | null; live_at: string | null; target: string | null; deploy_id?: string; environment?: "production"; named_by: "deployment" | "release" | "time" | null; changes: CauseChange[]; evidence: string[]; say: string }

const CANNOT = "Loki cannot tell which change this belongs to:";
const noCause = (why = "no deploy to production is in the record before the signal."): Cause => ({ build: null, live_at: null, target: null, named_by: null, changes: [], evidence: [], say: `${CANNOT} ${why}` });

/** Walk at most one more first-parent commit than we have matching records, ending at the observed previous build. */
function coverage(repo: string, before: string, build: string, recorded: Set<string>): string {
  const result = safeGitSpawn(repo, ["rev-list", "--first-parent", `--max-count=${recorded.size + 1}`, build, "--"], { encoding: "utf8" });
  if (result.status !== 0) return "The commit history is unavailable.";
  const chain = result.stdout.trim().split("\n"), stop = chain.indexOf(before);
  if (chain.slice(0, stop < 0 ? undefined : stop).some((c) => !recorded.has(c))) return "Some commits have no matching delivery record.";
  return stop < 1 ? "The previous build is missing from the first-parent history." : "Every new first-parent commit has a matching delivery record.";
}

const span = (ms: number): string => {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  const [n, unit] = minutes < 120 ? [minutes, "minute"] : minutes < 2880 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
};

const titleOf = (title: string): string => maskForModel(title.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim()).slice(0, 120);

/** The production build that was live when a signal came, and the changes it was the first to carry. Reads only. Never throws. */
export function causeOf(repoDir: string, recordDir: string, records: readonly DeliveryRecord[], at: string, release?: string | null, pinned?: { id: string; target: string; environment: "production" } | null): Cause {
  try {
    if (!pinned) return noCause("the sender did not name an exact deployment.");
    const t = Date.parse(at), journal = readShipJournal(recordDir);
    if (!journal.complete || !Number.isFinite(t)) return noCause("the signed deployment history is unavailable.");
    const lines = settled(journal.lines.filter(l => l.data.rehearsal !== true && l.environment === "production" && Date.parse(l.at) <= t)).filter(isMove);
    const hits = lines.filter(l => l.id === pinned.id && l.target === pinned.target && l.environment === pinned.environment && l.kind === "deploy");
    const move = hits.length === 1 ? hits[0] : undefined, build = move && liveBuild(move);
    const releaseSha = release?.trim().toLowerCase();
    if (!move || !build || (releaseSha && sha(releaseSha) && releaseSha !== build)) return noCause("the named deployment and its scope could not be confirmed.");
    const { target, at: live_at } = move;
    const went = t - Date.parse(live_at);
    const evidence = ["The sender names this exact deployment.", ...(went >= 0 ? [`It went live ${span(went)} before the first signal.`] : [])];
    const cause: Cause = { build, live_at, target, deploy_id: move.id, environment: "production", named_by: "deployment", changes: [], evidence, say: `${CANNOT} the build that was live is not in this copy of the repository.` };
    if (safeGitSpawn(repoDir, ["cat-file", "-e", `${build}^{commit}`]).status !== 0) return cause;
    const prior = target ? liveBefore(lines, target, "production", move.id) : null;
    const before = prior && !lines.some(row => row.id === prior.deploy && row.data.provider === "gitops") ? prior.commit : null;
    const matched = records.filter((r) => !!target && r.targets.includes(target) && r.merge_commit && firstCarried(repoDir, [r.merge_commit], build, before));
    cause.changes = matched
      .sort((a, b) => (a.merged_at ?? "").localeCompare(b.merged_at ?? "") || a.change.localeCompare(b.change))
      .map((r) => ({ change: r.change, title: titleOf(r.title), pr_url: r.pr_url, run_id: r.run_id, state: r.state, live_at: r.live_at, undo_step: pressable(r) }));
    const count = cause.changes.length;
    if (before) evidence.push(coverage(repoDir, before, build, new Set(matched.map((r) => r.merge_commit!))));
    else evidence.push("There is no earlier healthy build in the record to compare against.");
    cause.say = count === 1 ? `One recorded change, "${cause.changes[0]!.title}". The cause is unknown.` : count > 1 ? `${count} recorded changes reached production in this build. The cause is unknown.` : `${CANNOT} no delivered change could be matched to this build.`;
    return cause;
  } catch {
    return noCause();
  }
}


/** Only opaque references enter the signed journal. The boundary binds both
 * installations and the intake. A repeated order is stable only within it. */
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
export function paymentFinding(boundary: string, team: string | null, orders: readonly string[]) {
  if (!team || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(team) || !orders.length) return;
  return { team, orders: [...new Set(orders.map(id => hash(["payment-order", boundary, id])))].sort() };
}

export interface PaymentIncident {
  /** The first signed report after the latest failure in which every charge matched its order, withdrawn by a later one that does not say so. Absent: not known. */
  contained_at?: string;
  recovered_at?: string;
  /** How many times a new failure followed a signed recovery. */
  returns?: number;
  deploy_id?: string;
  id: string; release: string; outcome: "payment_reconciliation"; team: string; target: string; environment: string; opened: string; deadline: string; orders: string[];
}

/** The immutable repository enrollment named by a signed ship line. Viewer
 * authority is resolved separately and never taken from the journal. */
export type { PaymentIncidentScope } from "./ledger.ts";

/** Corroborate a watch with the admission of its independent customer report. */
export function paymentWatchAdmission(lines: readonly ReadLine[], watch: ReadLine, pin: ReportPin): boolean {
  const { target, environment, commit } = watch;
  const { deploy } = watch.data;
  if (!target || !environment || !commit || typeof deploy !== "string" || !watch.trusted || watch.by !== null) return false;
  const boundary = lines.filter(row => row.kind === "journey" && row.by === null &&
    row.data.act === "reported" && row.data.boundary_sha256 === pin.boundary_sha256);
  const admission = boundary.at(-1);
  return !!admission && admission.data.payment_expectation === undefined && admission.data.payment_failure === undefined &&
    reportAdmissionMatches(admission, { target, environment, commit, deploy, rehearsal: false }, pin) &&
    admission.data.payment_observed_through === undefined &&
    (admission.data.incident_scope === undefined || isDeepStrictEqual(admission.data.incident_scope, watch.data.incident_scope)) &&
    boundary.filter(row => row.data.sha256 === pin.sha256).length === 1 &&
    lines.indexOf(admission) < lines.indexOf(watch) && Date.parse(admission.at) <= Date.parse(watch.at);
}

/** Historical incidents remain visible after recovery. A different installation
 * has its own boundary and deadline. Never infer an owner from a later policy. */
export function paymentIncidents(recordDir: string, repoKey: string, scope?: PaymentIncidentScope): PaymentIncident[] {
  const journal = readShipJournal(recordDir);
  if (!journal.complete) throw new Error("The incident journal could not be verified.");
  const repo = createHash("sha256").update(repoKey).digest("hex");
  const scoped = scope ? journal.lines.filter(line => isDeepStrictEqual(paymentIncidentScope(line.data.incident_scope), scope) ||
    // A signed check definition can predate deployment. The enrollment-bound
    // watch must cite its exact confirmation digest.
    (line.data.incident_scope === undefined && line.kind === "journey" && line.by !== null &&
      ["confirm", "change"].includes(String(line.data.act)) && line.data.scope === repo)) :
    journal.lines.filter(line => line.data.incident_scope === undefined);
  if (scope && !scoped.some(line => line.kind === "deploy" && line.data.end === "accepted" &&
      line.data.rehearsal !== true && line.data.scope !== "rehearsal" && line.data.scope !== "offline_simulation"))
    throw new Error("The incident journal has no signed deployment for this enrollment.");
  const lines = paymentJournalLines(scoped);
  if (!lines) throw new Error("The payment incident journal contains conflicting observations.");
  const incidents = new Map<string, PaymentIncident>();
  const localOnly = (line: ReadLine) => line.data.rehearsal === true ||
    line.data.scope === "offline_simulation" || line.data.scope === "rehearsal";
  const moves = settled(lines).filter(line => line.kind === "deploy" && line.trusted && line.data.end === "accepted" && !localOnly(line));
  if (scope) {
    const deployments = new Set(moves.map(move => move.id));
    if (moves.some(move => !move.target || !move.environment || !move.commit || !isDeepStrictEqual(paymentDeployScope(journal.lines,
      { deploy: move.id, target: move.target, environment: move.environment, commit: move.commit }), scope)) ||
      journal.lines.some(line => line.kind === "journey" && typeof line.data.deploy === "string" && deployments.has(line.data.deploy) &&
        (line.data.payment_failure || line.data.act === "payment_recovered") &&
        !isDeepStrictEqual(paymentIncidentScope(line.data.incident_scope), scope)))
      throw new Error("The incident journal has contradictory scope for this deployment.");
  }
  const failures = new Map<string, ReadLine>(), reports = new Map<string, ReadLine>();
  const watched = new Map<string, ReadLine | null>(), confirmed = new Map<string, ReadLine>();
  const incidentKey = scope ? JSON.stringify([scope.host, scope.repo, scope.enrollment_id]) : repoKey;
  for (const [index, line] of lines.entries()) {
    const { act, boundary_sha256: boundary, payment_failure: finding, observed_at: at } = line.data;
    if (line.kind !== "journey" || localOnly(line)) continue;
    if (line.by !== null) {
      if (typeof line.data.id === "string") confirmed.set(line.data.id, line);
      continue;
    }
    if (act === "watched") watched.set(line.id, watched.has(line.id) ? null : line);
    if (act === "reported" && digest(boundary)) {
      reports.set(boundary, line);
      const failure = failures.get(boundary), row = incidents.get(hash(["payment-reconciliation", incidentKey, boundary]));
      // A later report that does not say every order matched (no team to name it to, say) ends an earlier containment.
      if (row && !row.recovered_at && line.data.payment_expectation && line.data.payment_clear !== true) delete row.contained_at;
      if (row && failure && line.data.payment_clear === true && !finding && line.data.deploy === failure.data.deploy &&
          line.commit === row.release && line.target === row.target && line.environment === row.environment &&
          Number(line.data.generation) > Number(failure.data.generation) &&
          Date.parse(String(at)) > Date.parse(String(failure.data.payment_observed_through)) &&
          isDeepStrictEqual(line.data.payment_expectation, failure.data.payment_expectation)) row.contained_at ??= line.at;
    }
    if (act === "payment_recovered" && digest(boundary)) {
      const row = incidents.get(hash(["payment-reconciliation", incidentKey, boundary]));
      // A signed recovery can be replayed or its supporting records can be removed.
      // Require the latest failure, later settlement and both signed sets of customer checks.
      const failure = failures.get(boundary), settled = reports.get(boundary);
      const { checks, watches } = line.data;
      if (!row?.deploy_id || !failure || !settled || line.data.deploy !== row.deploy_id || failure.data.deploy !== row.deploy_id || settled.data.deploy !== row.deploy_id || row.team !== line.data.team || row.target !== line.target ||
          row.environment !== line.environment || row.release !== line.commit || failure.id !== line.data.failure ||
          settled.commit !== row.release || settled.target !== row.target || settled.environment !== row.environment ||
          settled.data.payment_failure || !digest(line.data.sha256) || settled.data.sha256 !== line.data.sha256 ||
          !(Date.parse(String(settled.data.observed_at)) > Date.parse(String(failure.data.payment_observed_through))) ||
          !(Number(settled.data.generation) > Number(failure.data.generation)) ||
          !Array.isArray(checks) || checks.length !== 2 || !checks.every(digest) || checks[0] === checks[1] ||
          !Array.isArray(watches) || watches.length !== 2) continue;
      const scope = failure.data.payment_expectation as Record<string, unknown> | undefined;
      if (!scope || !digest(scope.sender_boundary) || !digest(scope.receiver_boundary) ||
          !digest(scope.expected_operations_sha256) || !digest(scope.expected_outcomes_sha256) ||
          scope.sender !== row.target || scope.sender_deploy !== row.deploy_id || typeof scope.receiver !== "string" ||
          typeof scope.receiver_deploy !== "string" || scope.receiver === scope.sender || scope.receiver_deploy === scope.sender_deploy ||
          scope.receiver_boundary === scope.sender_boundary || hash(["loki-payments-v3", scope.sender_boundary,
            scope.receiver_boundary, scope.expected_operations_sha256, scope.expected_outcomes_sha256]) !== boundary ||
          JSON.stringify(scope) !== JSON.stringify(settled.data.payment_expectation)) continue;
      const preceding = lines.slice(0, index), current = standings(preceding), used = new Set<string>();
      // Ordinary journey admissions can predate the enrollment tag carried by
      // the watch. Use the precise scoped deploy and boundary, never a slug.
      const position = journal.lines.indexOf(line);
      const admittedHistory = journal.lines.slice(0, position);
      const shown = (["sender", "receiver"] as const).every((role, i) => {
        const target = scope[role], deployment = scope[`${role}_deploy`], serviceBoundary = scope[`${role}_boundary`];
        const installed = current.find(s => s.target === target && s.environment === row.environment);
        if (!installed || installed.deploy !== deployment || installed.rehearsal || installed.state !== "live" ||
            !installed.healthy || !installed.commit || (i === 0 && installed.commit !== row.release)) return false;
        const move = preceding.findLast(l => l.id === deployment && l.target === target && l.environment === row.environment && isMove(l));
        if (move?.data.provider === "gitops") return false;
        const setup = move?.data.target_sha256;
        const ids: unknown = watches[i];
        if (!digest(setup) || !Array.isArray(ids) || !ids.length || ids.length > 1024) return false;
        const checksAtSite: string[][] = [], names = new Set<string>();
        let reportIdentity: string | undefined;
        for (const id of ids) {
          if (typeof id !== "string" || used.has(id)) return false;
          used.add(id);
          const pass = watched.get(id), pin = pass?.data.report as Partial<ReportPin> | undefined;
          const name = pass?.data.id, confirmation = pass?.data.confirmation;
          const approved = typeof name === "string" ? confirmed.get(name) : undefined;
          if (!pass || !pin || typeof name !== "string" || names.has(name) || !digest(confirmation) || !approved ||
              !["confirm", "change"].includes(String(approved.data.act)) || approved.data.scope !== repo ||
              approved.target !== null || approved.environment !== null || approved.commit !== null ||
              !digest(approved.data.hash) || hash([approved.id, approved.data.hash]) !== confirmation ||
              pass.target !== target || pass.environment !== row.environment || pass.commit !== installed.commit || pass.data.deploy !== deployment ||
              pass.data.setup !== setup || pass.data.ok !== true || pin.sha256 !== checks[i] || pin.boundary_sha256 !== serviceBoundary ||
              !Number.isSafeInteger(pin.generation) || Number(pin.generation) < 1 ||
              !paymentWatchAdmission(admittedHistory, pass, pin as ReportPin) ||
              !(Date.parse(approved.at) <= Date.parse(pass.at) && Date.parse(String(settled.data.payment_observed_through)) <= Date.parse(String(pin.observed_at)) &&
                Date.parse(String(pin.observed_at)) <= Date.parse(pass.at) && Date.parse(pass.at) <= Date.parse(line.at))) return false;
          const identity = JSON.stringify([pin.generation, pin.observed_at]);
          if (reportIdentity !== undefined && reportIdentity !== identity) return false;
          reportIdentity = identity;
          checksAtSite.push([name, confirmation]); names.add(name);
        }
        return hash(["loki.journey-report/1", repo, target, row.environment, setup, deployment, installed.commit, installed.at,
          ...(installed.provider_id ? [installed.provider_id] : []), checksAtSite]) === serviceBoundary;
      });
      if (shown) row.recovered_at ??= line.at;
      continue;
    }
    if (act !== "reported" || !finding) continue;
    const { team, orders } = finding as { team: string; orders: string[] };
    if (!digest(boundary) || !digest(line.data.sha256) || !line.target || !line.environment || !sha(line.commit) ||
        typeof at !== "string" || !Number.isFinite(Date.parse(at)) || typeof team !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(team) ||
        !Array.isArray(orders) || !orders.length || orders.length > 256 || !orders.every(digest))
      throw new Error("The signed payment finding is incomplete.");
    const id = hash(["payment-reconciliation", incidentKey, boundary]);
    failures.set(boundary, line);
    const prior = incidents.get(id);
    if (prior && (prior.release !== line.commit || prior.team !== team || prior.target !== line.target || prior.environment !== line.environment))
      throw new Error("The incident owner or installation changed.");
    const opened = prior?.opened ?? at;
    const matched = moves.filter(m => m.id === line.data.deploy && m.target === line.target && m.environment === line.environment && m.commit === line.commit);
    const deployment = matched.length === 1 ? matched[0]!.id : undefined;
    if (scope && (!deployment || team !== scope.team)) throw new Error("The payment finding does not match a signed deployment and team in this enrollment.");
    const deploy_id = !prior || prior.deploy_id === deployment ? deployment : undefined;
    const returns = (prior?.returns ?? 0) + (prior?.recovered_at ? 1 : 0);
    incidents.set(id, { id, ...(returns ? { returns } : {}), ...(deploy_id ? { deploy_id } : {}), release: line.commit, outcome: "payment_reconciliation", team, target: line.target, environment: line.environment, opened,
      deadline: new Date(Date.parse(opened) + 3600000).toISOString(), orders: [...new Set([...(prior?.orders ?? []), ...orders])].sort() });
  }
  return [...incidents.values()];
}

/** Read the uniquely failed journey at incident intake and verify recovery against its current installation. */
export function journeyRecovery(repoDir: string, cause: Cause, incidentAt: string) {
  if (cause.named_by !== "deployment" || !cause.build || !cause.target || !cause.deploy_id) return [];
  const at = Date.parse(incidentAt), liveAt = Date.parse(cause.live_at ?? ""), now = Date.now();
  if (!(liveAt <= at && at <= now)) return [];
  const p = placeOf(repoDir), journal = readShipJournal(p.recordDir);
  if (!journal.complete) return [];
  const reports = new Map<string, ReadLine>();
  const atIntake = new Map<string, { line: ReadLine; pin: ReportPin | null }>();
  const latest = new Map<string, { line: ReadLine; pin: ReportPin | null }>();
  for (const line of journal.lines) {
    const time = Date.parse(line.at);
    if (line.kind !== "journey" || line.by !== null || line.commit !== cause.build ||
        line.target !== cause.target || line.environment !== "production" || !(time >= liveAt && time <= now)) continue;
    const { act, id, report, deploy, setup, confirmation } = line.data;
    if (act === "reported" && digest(line.data.sha256)) reports.set(line.data.sha256, line);
    if (act !== "watched" || deploy !== cause.deploy_id || typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(id) ||
        !digest(setup) || !digest(confirmation)) continue;
    const pin = report as ReportPin | undefined;
    const admitted = pin && reports.get(pin.sha256);
    const valid = pin && admitted && digest(pin.boundary_sha256) && admitted.data.boundary_sha256 === pin.boundary_sha256 &&
      admitted.data.observed_at === pin.observed_at && admitted.data.generation === pin.generation &&
      Number.isSafeInteger(pin.generation) && pin.generation > 0 &&
      Date.parse(pin.observed_at) >= liveAt && Date.parse(pin.observed_at) <= Date.parse(admitted.at) && Date.parse(admitted.at) <= time &&
      Array.isArray(line.data.seen) && line.data.seen.length > 0;
    const watched = { line, pin: valid && pin ? pin : null };
    const last = latest.get(id), intake = atIntake.get(id);
    if (!last || time >= Date.parse(last.line.at)) latest.set(id, watched);
    if (time <= at && (!intake || time >= Date.parse(intake.line.at))) atIntake.set(id, watched);
  }
  const failures = [...atIntake].filter(([, watched]) => watched.line.data.ok === false && watched.pin);
  if (failures.length !== 1) return [];
  const [journey, failure] = failures[0]!;
  const pass = latest.get(journey);
  const { deploy, setup, confirmation } = failure.line.data;
  const target = p.policy.targets.find(t => t.name === cause.target);
  const monitor = target && targetMonitor(p, target, "production");
  const fresh = monitor && monitor.request.commit === cause.build && monitor.request.deploy === deploy &&
    monitor.request.setup === setup && monitor.request.checks.some(c => c.id === journey && c.confirmation === confirmation) &&
    readJourneyReport(repoDir, monitor, p.env);
  const recovered = fresh && pass?.pin && failure.pin && pass.line.data.ok === true &&
    pass.line.data.setup === setup && pass.line.data.confirmation === confirmation &&
    pass.pin.boundary_sha256 === failure.pin.boundary_sha256 && pass.pin.sha256 === fresh.pin.sha256 &&
    pass.pin.generation > failure.pin.generation && Date.parse(pass.pin.observed_at) > Math.max(at, Date.parse(failure.line.at)) &&
    JSON.stringify(pass.line.data.seen) === JSON.stringify(fresh.rows.get(String(confirmation)));
  return [{ journey, failed_at: failure.line.at, recovered_at: recovered ? pass?.line.at ?? null : null }];
}

/** The failing request traces of an incident window, for the incident record. null: the target names no trace source, so none are read. */
export async function incidentTraces(repoDir: string, target: TargetSpec | undefined, from: string | null | undefined, to: string): Promise<TraceReading | null> {
  return target?.traces ? readTraces(repoDir, target.traces, from, to) : null;
}

/** For a repair asked from signals, before an incident line exists: from the time the named deployment went live to the last signal. "" without a source. */
export async function causeTraces(repoDir: string, cause: Pick<Cause, "target" | "live_at">, until: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    const target = placeOf(repoDir, env).policy.targets.find((t) => t.name === cause.target);
    const reading = await incidentTraces(repoDir, target, cause.live_at, until);
    return reading ? traceText(reading, TRACE_ROOM) : "";
  } catch {
    return "";
  }
}

/** The share of a repair brief the traces get; the rest of them stays in the incident record. */
const TRACE_ROOM = 2000;

/** The traces of the last rollback or incident of this change, for its repair brief: those the incident line holds, else read from the target's export
 *  file. An address is not read here. "" when the target names no source. Never throws. */
export function repairTraces(repoDir: string, recordDir: string, change: string | null, env: NodeJS.ProcessEnv = process.env): string {
  try {
    const event = afterDeployOf(repoDir, recordDir, { merge_sha: change, final_head: null, delivered_head: null, state: "merged" }).at(-1);
    if (!event) return "";
    const lines = readShip(recordDir).filter((l) => l.trusted);
    const held = lines.find((l) => l.id === event.id && l.kind === "incident")?.data["traces"] as TraceReading | undefined;
    if (held && typeof held.say === "string" && Array.isArray(held.failures)) return traceText(held, TRACE_ROOM);
    const source = placeOf(repoDir, env).policy.targets.find((t) => t.name === event.target)?.traces;
    if (!source) return "";
    if (source.file === undefined) return "Request traces: No traces read: none were recorded for this incident.";
    const deploy = lines.find((l) => l.id === event.deploy_id && l.kind === "deploy");
    return traceText(readTraceFile(repoDir, source.file, deploy?.at, event.at), TRACE_ROOM);
  } catch {
    return "";
  }
}
