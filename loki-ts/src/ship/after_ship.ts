// Which changes a rolled back build, an incident or a signal belongs to (#772). A build carries every change merged since the build before it, so a change is linked
// to the first production build that held it by git ancestry. A deployment timeline alone cannot establish the cause of a signal.
import { createHash } from "node:crypto";
import { maskForModel } from "../util/redact.ts";
import { safeGitSpawn } from "../util/safe_git.ts";
import type { AfterDeployEvent, RunOutcome } from "../util/repo_record.ts";
import { pressable, type DeliverStateName, type DeliveryRecord } from "./deliver.ts";
import { isMove, nowOf, readShip, readShipJournal, settled, type ReadLine } from "./ledger.ts";

const sha = (s: unknown): s is string => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(s);
const holds = (repoDir: string, change: string, build: string): boolean | null => {
  if (!sha(change) || !sha(build)) return null;
  if (change === build) return true;
  const status = safeGitSpawn(repoDir, ["merge-base", "--is-ancestor", change, build]).status;
  return status === 0 ? true : status === 1 ? false : null;
};
const liveBuild = (l: ReadLine): string | null => {
  const n = nowOf(l);
  return isMove(l) && (l.data["end"] === "accepted" || l.data["end"] === "rolled back") && n?.state === "live" && n.healthy === true && sha(n.commit) ? n.commit : null;
};
const production = (recordDir: string, until = Infinity): ReadLine[] => settled(readShip(recordDir).filter((l) => l.trusted && l.data["rehearsal"] !== true && l.environment === "production" && Date.parse(l.at) <= until));
const deployed = (l: ReadLine, commit: string): boolean => l.kind === "deploy" && l.commit === commit && ["held", "accepted", "rolled back"].includes(String(l.data["end"]));

/** The production build live before this target first received the commit. A missing baseline never proves that every ancestor was new. */
function buildBefore(lines: readonly ReadLine[], target: string | null, commit: string): string | null | undefined {
  const first = lines.findIndex((l) => l.target === target && deployed(l, commit));
  if (first < 0) return undefined;
  return lines.slice(0, first).filter((l) => l.target === target).map(liveBuild).findLast((c) => !!c && c !== commit) ?? null;
}

const changeOf = (o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">): string | null => o.merge_sha ?? o.final_head ?? o.delivered_head;
export function firstCarried(repoDir: string, shas: readonly string[], build: string, before: string | null | undefined): boolean {
  if (!sha(build)) return false;
  return !before ? shas.includes(build) : shas.some((s) => holds(repoDir, s, build) === true && holds(repoDir, s, before) === false);
}

/** An interrupted, failed or still-held rollback is not a completed outcome. A later acceptance names exactly which rollback finished. */
function completed(lines: readonly ReadLine[], l: ReadLine, i: number): ReadLine | null {
  if (l.kind === "incident") return l;
  const rollback = (r: ReadLine) => (r.kind === "rollback" || r.kind === "deploy") && r.target === l.target;
  if (rollback(l) && l.data["end"] === "rolled back" && (l.data["rolled_back"] as { ok?: boolean } | null)?.ok === true) return l;
  if (l.kind !== "accept" || l.data["end"] !== "accepted") return null;
  return lines.slice(0, i).findLast((r) => rollback(r) && r.id === l.data["accepts"] && r.data["end"] === "held" && (r.data["rolled_back"] as { to?: string } | null)?.to === l.commit) ?? null;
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
    const target = source.target ?? (new Set(matches.map((m) => m.target)).size === 1 ? matches[0]!.target : null);
    const deploy = target ? matches.findLast((x) => x.target === target && (!source.data["rolled_back_deploy"] || source.data["rolled_back_deploy"] === x.id)) : null;
    if (!firstCarried(repoDir, [change], build, buildBefore(earlier, target, build))) return [];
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
export function liveSince(repoDir: string, recordDir: string, o: Pick<RunOutcome, "merge_sha" | "final_head" | "delivered_head">, target: string | null = null): { at: string; commit: string } | null {
  const change = changeOf(o);
  if (!sha(change)) return null;
  for (const l of production(recordDir)) {
    if (l.data["end"] !== "accepted" || (target !== null && l.target !== target)) continue;
    const commit = liveBuild(l);
    if (commit && holds(repoDir, change, commit) === true) return { at: l.at, commit };
  }
  return null;
}

export interface CauseChange { change: string; title: string; pr_url: string; run_id: string | null; state: DeliverStateName; live_at: string | null; undo_step: number | null }
export interface Cause { build: string | null; live_at: string | null; target: string | null; named_by: "release" | "time" | null; changes: CauseChange[]; evidence: string[]; say: string }

const CANNOT = "Loki cannot tell which change this belongs to:";
const noCause = (why = "no deploy to production is in the record before the signal."): Cause => ({ build: null, live_at: null, target: null, named_by: null, changes: [], evidence: [], say: `${CANNOT} ${why}` });

/** A recognized release must exist at the time of the signal. Without one, the time must identify a single healthy target. */
function causeMove(moves: readonly ReadLine[], release: string): { move: ReadLine; build: string; named_by: "release" | "time" } | null {
  const live = moves.flatMap((move) => {
    const build = liveBuild(move);
    return build ? [{ move, build }] : [];
  });
  if (/^[0-9a-f]{7,64}$/.test(release)) {
    const matches = live.filter((x) => x.build.startsWith(release));
    return new Set(matches.map((x) => x.move.target + "/" + x.build)).size === 1 ? { ...matches.at(-1)!, named_by: "release" } : null;
  }
  const last = new Map(moves.map((l) => [l.target, l]));
  const there = live.filter((x) => last.get(x.move.target) === x.move);
  return there.length === 1 ? { ...there[0]!, named_by: "time" } : null;
}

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
export function causeOf(repoDir: string, recordDir: string, records: readonly DeliveryRecord[], at: string, release?: string | null): Cause {
  try {
    const t = Date.parse(at);
    const lines = production(recordDir, t).filter(isMove);
    const found = causeMove(lines, release?.trim().toLowerCase() ?? "");
    if (!found) return lines.length ? noCause("the signal cannot be matched to one healthy build and target.") : noCause();
    const { build, named_by } = found;
    const { target, at: live_at } = found.move;
    const went = t - Date.parse(live_at);
    const evidence = [...(named_by === "release" ? ["The sender names this build."] : []), ...(went >= 0 ? [`It went live ${span(went)} before the first signal.`] : [])];
    const cause: Cause = { build, live_at, target, named_by, changes: [], evidence, say: `${CANNOT} the build that was live is not in this copy of the repository.` };
    if (safeGitSpawn(repoDir, ["cat-file", "-e", `${build}^{commit}`]).status !== 0) return cause;
    const before = buildBefore(lines, target, build);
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
  recovered_at?: string;
  id: string; release: string; outcome: "payment_reconciliation"; team: string; target: string; environment: string; opened: string; deadline: string; orders: string[];
}

/** Historical incidents remain visible after recovery. A different installation
 * has its own boundary and deadline. Never infer an owner from a later policy. */
export function paymentIncidents(recordDir: string, repoKey: string): PaymentIncident[] {
  const journal = readShipJournal(recordDir);
  if (!journal.complete) throw new Error("The incident journal could not be verified.");
  const incidents = new Map<string, PaymentIncident>();
  const failures = new Map<string, ReadLine>(), reports = new Map<string, ReadLine>(), watched = new Map<string, ReadLine>();
  for (const line of journal.lines) {
    const { act, boundary_sha256: boundary, payment_failure: finding, observed_at: at } = line.data;
    if (line.kind !== "journey" || line.by !== null) continue;
    if (act === "watched") watched.set(line.id, line);
    if (act === "reported" && digest(boundary)) reports.set(boundary, line);
    if (act === "payment_recovered" && digest(boundary)) {
      const row = incidents.get(hash(["payment-reconciliation", repoKey, boundary]));
      // A signed recovery can be replayed or its supporting records can be removed.
      // Require the latest failure, later settlement and both signed sets of customer checks.
      const failure = failures.get(boundary), settled = reports.get(boundary);
      const { checks, watches } = line.data;
      if (!row || !failure || !settled || row.team !== line.data.team || row.target !== line.target ||
          row.environment !== line.environment || row.release !== line.commit || failure.id !== line.data.failure ||
          settled.commit !== row.release || settled.target !== row.target || settled.environment !== row.environment ||
          settled.data.payment_failure || !digest(line.data.sha256) || settled.data.sha256 !== line.data.sha256 ||
          !(Date.parse(String(settled.data.observed_at)) > Date.parse(String(failure.data.payment_observed_through))) ||
          !(Number(settled.data.generation) > Number(failure.data.generation)) ||
          !Array.isArray(checks) || checks.length !== 2 || !checks.every(digest) || checks[0] === checks[1] ||
          !Array.isArray(watches) || watches.length !== 2) continue;
      const shown = watches.every((ids, i) => Array.isArray(ids) && ids.length && ids.every(id => {
        const pass = watched.get(id), pin = pass?.data.report as { sha256?: string; observed_at?: string } | undefined;
        return pass?.environment === row.environment && pass.data.ok === true && pin?.sha256 === checks[i] &&
          Date.parse(String(pin?.observed_at)) >= Date.parse(String(settled.data.payment_observed_through));
      }));
      if (shown) row.recovered_at ??= line.at;
      continue;
    }
    if (act !== "reported" || !finding) continue;
    const { team, orders } = finding as { team: string; orders: string[] };
    if (!digest(boundary) || !digest(line.data.sha256) || !line.target || !line.environment || !sha(line.commit) ||
        typeof at !== "string" || !Number.isFinite(Date.parse(at)) || typeof team !== "string" || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(team) ||
        !Array.isArray(orders) || !orders.length || orders.length > 256 || !orders.every(digest))
      throw new Error("The signed payment finding is incomplete.");
    const id = hash(["payment-reconciliation", repoKey, boundary]);
    failures.set(boundary, line);
    const prior = incidents.get(id);
    if (prior && (prior.release !== line.commit || prior.team !== team || prior.target !== line.target || prior.environment !== line.environment))
      throw new Error("The incident owner or installation changed.");
    const opened = prior?.opened ?? at;
    incidents.set(id, { id, release: line.commit, outcome: "payment_reconciliation", team, target: line.target, environment: line.environment, opened,
      deadline: new Date(Date.parse(opened) + 3600000).toISOString(), orders: [...new Set([...(prior?.orders ?? []), ...orders])].sort() });
  }
  return [...incidents.values()];
}
