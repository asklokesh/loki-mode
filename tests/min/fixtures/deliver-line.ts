import "./home-guard.ts";
// Drives the delivery line (loki-ts/src/ship/deliver.ts) with fake deps; run by tests/min/delivery.sh. New file: no fixture drives the line.
// Hermetic: no host, no deploy target, no model. Prints "PASS <case>: expected .. got .." or "FAIL ..".
// Usage: HOME=<tmp>/home bun deliver-line.ts <repo root> <tmp dir>
import { join } from "node:path";

const [ROOT] = process.argv.slice(2) as [string];
const line = await import(join(ROOT, "loki-ts/src/ship/deliver.ts"));

const ok = <T>(value: T) => ({ ok: true as const, value });
const unsure = { ok: false as const, reason: "The host did not answer clearly.", retryable: false, unsure: true as const };

const refused = { ok: false as const, reason: "The host refused.", retryable: false };

function world() {
  const w = {
    on: true, offAfter: Infinity, asked: 0, limit: null as number | null, spent: 0, now: Date.parse("2026-01-01T00:00:00Z"),
    look: { state: "open", head: "aaa" as string | null, merge_commit: null as string | null, merged_by: null as string | null, checks: "green", behind: false, open_remarks: 0, armed: false },
    unreadable: false, live: true, may: true, yes: null as string | null, die: false as boolean | string, unmeasured: false, there: null as boolean | null, newest: true, open: null as string | null, told: [] as string[], cut: null as string | null, acts: [] as string[], saved: null as any,
    deps: null as any,
  };
  const act = (name: string) => {
    w.acts.push(name);
    if (w.die === true || w.die === name) throw new Error("killed");
  };
  w.deps = {
    now: () => new Date(w.now),
    state: () => ({ on: w.on && w.asked++ < w.offAfter, targets: ["web"], until: null, limit_usd: w.limit, spent_usd: w.spent, unmeasured: w.unmeasured }),
    save: (r: any) => { w.saved = structuredClone(r); },
    emit: () => {},
    mergeTurn: () => true,
    newest: () => w.newest,
    look: async () => (w.unreadable ? unsure : ok({ ...w.look })),
    rules: async () => ok({ requires_status: true, auto_merge: true, say: "" }),
    answer: async () => { act("answer"); const behind = w.look.behind; w.look = { ...w.look, head: "bbb", behind: false, checks: "green" }; if (behind) w.acts.push("updated"); return ok({ head: "bbb", usd: 1, left: 0 }); },
    sealed: async () => ok({ verified: true, why: null }),
    journeys: async (at: string) => ok({ may: at === "live" ? w.live : w.may, reasons: ["No journey is confirmed for this repository, so a person merges every change."] }),
    mergeAnswer: async () => { act("post_answer"); return ok({ may: w.may, category: "fix", reasons: w.may ? [] : ["No journey is confirmed for this repository, so a person merges every change."] }); },
    arm: async () => { act("arm"); w.look.armed = true; return w.cut === "arm" ? unsure : ok(undefined); },
    disarm: async () => { act("disarm"); if (w.cut === "disarm") return refused; w.look.armed = false; return ok(undefined); },
    deploy: async (environment: string) => { act(`deploy_${environment}`); return ok({ end: "accepted", say: "" }); },
    yes: () => ok(w.yes === null ? null : { by: w.yes }),
    takeBack: async () => { act("take_back"); if (w.cut === "take_back") return refused; w.live = true; return ok({ say: "" }); },
    revert: async () => { act("revert"); return ok({ pr_url: "https://example.test/pr/2" }); },
    reverted: async () => (w.unreadable ? unsure : ok(w.open === null ? null : { pr_url: w.open })),
    takeKindBack: async () => { act("take_kind_back"); return ok(undefined); },
    pause: () => { act("pause"); return ok(undefined); },
    installed: async () => w.there === true ? { by: w.yes } : null,
    there: () => w.there,
    spent: (usd: number | null) => {
      w.spent += usd ?? 0;
      w.unmeasured ||= usd === null;
    },
    tell: async (_r: any, sentence: string) => void w.told.push(sentence),
  };
  return w;
}

const fresh = () => line.newRecord({ repo: "o/n", change: "1", pr_url: "https://example.test/pr/1", branch: "loki/x", base: "main", title: "A change", head: "aaa", run_id: null, ids: { goal: null, work: null, run: null, session: null }, trace_id: null, targets: ["web"], now: new Date("2026-01-01T00:00:00Z") });
async function walk(w: ReturnType<typeof world>, r: any, until: string, n = 20): Promise<any> {
  for (let i = 0; i < n && r.state !== until; i++) r = await line.step(r, w.deps);
  return r;
}
const merge = (w: ReturnType<typeof world>) => { w.look = { ...w.look, state: "merged", merge_commit: "ccc", armed: false }; };
async function armed(w: ReturnType<typeof world>) { return walk(w, fresh(), "armed"); }
async function watched(w: ReturnType<typeof world>) {
  let r = await armed(w);
  merge(w);
  w.yes = "Ana";
  return walk(w, r, "watching");
}
/** A take-back that had begun: the build is out of one of two places, and the rest is still to do. */
async function begun(w: ReturnType<typeof world>) {
  const r = await watched(w);
  r.targets = ["api", "web"];
  r.done.push("deploy_production:api:ccc", "take_back:production:api:ccc");
  w.live = false;
  w.acts.length = 0;
  return r;
}
function row(name: string, expected: unknown, got: unknown, witness?: string): void {
  const e = JSON.stringify(expected), g = JSON.stringify(got);
  if (e !== g) process.exitCode = 1;
  else if (witness && process.env.LOKI_ENTERPRISE_SIMULATION === "1") console.log("QUEUE_CHECK " + witness);
  console.log(`${e === g ? "PASS" : "FAIL"} ${name}: expected ${e} got ${g}`);
}

// Reopen the delivery file, signed request and host response in a new process.
// The host fixture retains the entry, never the signing key or worker memory.
if (process.argv[4] === "--queue-observe") {
  const repo = process.argv[3]!;
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { githubAdapter } = await import(join(ROOT, "loki-ts/src/integrations/github.ts"));
  const { acceptedQueueEntry, queueEligible, submitQueueRequest } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const { readShipJournal, queueJournal, shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const dir = shipRecordDir(repo), records = line.readRecords(dir), saved = records[0]!, q = saved?.queue_request;
  if (records.unreadable || records.length !== 1 || !q?.github || q.entry || q.group || q.final)
    throw new Error("Expected the original unresolved queue request");
  const permit = readShipJournal(dir).lines.find((l: any) => l.trusted && l.kind === "alone" &&
    l.data.act === "allow" && l.data.repo === q.repo && l.data.queue?.branch === q.base);
  const file = join(repo, "enqueue.json"), host = JSON.parse(readFileSync(file, "utf8"));
  let replay = false;
  const sent = await submitQueueRequest(dir, saved, q, () => true, () => { replay = true; },
    async () => { replay = true; return unsure; });
  if (sent !== null || replay || !permit || q.github.authority !== JSON.stringify(["ship-test-switch", permit.id]))
    throw new Error("An unresolved mutation must only be observed under the original permit");
  const seen = await githubAdapter({ gh: async (args: string[]) => {
    if (args[3] !== "graphql" || args.some(v => v.startsWith("query=mutation"))) throw new Error("Unexpected queue write");
    host.calls.push("read");
    writeFileSync(file, JSON.stringify(host));
    return { code: 0, stderr: "", stdout: JSON.stringify(host.response) };
  } }).queueState({ repoDir: repo, pinnedOrigin: "https://github.com/o/n.git", env: { GH_HOST: "github.com" },
    change: q.change, head: q.head, base: q.base });
  if (!seen.ok || !queueEligible(seen.value, q.head, q.base, q.github.pull) || !seen.value.entry ||
      seen.value.branchTip !== q.github.tip || seen.value.entryBase !== q.github.tip) throw new Error("Wrong host queue entry");
  const signed = acceptedQueueEntry(q, permit.data.queue.public_key, seen.value.entry, { LOKI_MERGE_QUEUE_EVIDENCE_DIR: repo });
  if (signed) queueJournal(dir, { ...q, entry: seen.value.entry }, true);
  const reopened = line.readRecords(dir)[0]!.queue_request;
  const w = world();
  // Even an affirmative reply cannot substitute for the journaled final revision.
  w.deps.githubQueue = async () => ({ final: seen.value.entryHead });
  const held = await line.step({ ...saved, queue_request: reopened, state: "merged", merge_commit: seen.value.entryHead }, w.deps);
  if (held.waits !== "The final queue confirmation changed.") throw new Error("Accepted an unrecorded final revision");
  w.deps.githubQueue = async () => ({ wait: "Unconfirmed final revision" });
  for (const state of ["merged", "preview", "staging", "waiting_for_yes"])
    await line.step({ ...saved, queue_request: reopened, state, merge_commit: seen.value.entryHead }, w.deps);
  w.deps.githubQueue = async () => null;
  await line.step(saved, w.deps);
  console.log(JSON.stringify({ pid: process.pid, seen, signed, reopened, actions: w.acts }));
  process.exit(0);
}

if (process.argv[4] === "--queue-recovery") {
  const repo = process.argv[3]!;
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { localDeps } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const file = join(repo, "host.json");
  const seen = JSON.parse(readFileSync(file, "utf8"));
  const saveHost = () => writeFileSync(file, JSON.stringify(seen));
  const deps = localDeps(repo, { ...process.env, LOKI_MERGE_QUEUE_EVIDENCE_DIR: repo }, {
    system: "github", standIn: false,
    queuePolicyStatus: async ({ revision }: { revision: string }) => ok(seen.statuses[revision]),
    queueState: async () => ok(seen.pr),
    setStatus: async ({ sha, state, description }: { sha: string; state: string; description: string }) => {
      seen.writes.push([sha, state]);
      seen.statuses[sha] = { state, description };
      saveHost();
      return ok(undefined);
    },
  } as any);
  const saved = line.readRecords(shipRecordDir(repo))[0]!;
  const stripped = { ...saved, queue_request: undefined };
  const bypass = await deps.arm(stripped, stripped.head!);
  if (bypass.ok || !bypass.reason.includes("does not authorize direct merge"))
    throw new Error("The signed queue origin did not block direct merge without the mutable request.");
  const after = await line.step(saved, {
    ...deps,
    emit: () => {},
    arm: async () => { throw new Error("unexpected direct merge"); },
    deploy: async () => { throw new Error("unexpected deployment"); },
  });
  console.log(JSON.stringify([process.pid, after.state, after.queue_request?.request, after.withdraw_status === true]));
  process.exit(0);
}

{
  const w = world(), r = fresh();
  r.state = "merged";
  r.merge_commit = "b".repeat(40);
  w.deps.queueGuard = async () => "Combined revision unknown";
  const held = await line.step(r, w.deps);
  const restarted = await line.step(structuredClone(held), w.deps);
  row("a merged PR and restart cannot supply missing queue evidence", ["merged", "Combined revision unknown", []],
    [restarted.state, restarted.waits, w.acts]);
  delete w.deps.queueGuard;
  r.queue_request = { repo: r.repo, change: r.change, head: r.head!, base: r.base, request: "lost" };
  for (const state of ["merged", "preview", "staging", "waiting_for_yes"] as const)
    await line.step({ ...r, state }, w.deps);
  row("an absent adapter cannot resume a queue request as ordinary delivery", [], w.acts);
}

{
  const w = world(), r = fresh();
  r.state = "answered";
  r.done = [line.mayKey(r)];
  r.queue_request = { repo: r.repo, change: r.change, head: r.head!, base: r.base, request: "q",
    github: { pull: "original", tip: "a".repeat(40), authority: "signed", requested_at: r.opened_at } };
  w.on = false;
  r.done.push("queue_status_withdrawn:q", "queue_status_withdrawn:q:group");
  let reads = 0;
  w.deps.queueTerminal = async () => { reads++; return null; };
  const waiting = await line.step(r, w.deps);
  const retry = await line.step(structuredClone(waiting), w.deps);
  row("cached withdrawals cannot skip fresh host confirmation after restart",
    [true, true, false, 2], [line.needsCancellation(retry), retry.withdraw_status, line.ended(retry), reads]);
  const entered = await line.step({ ...structuredClone(retry), queue_request: { ...retry.queue_request, entry: "seen" } }, w.deps);
  row("only a request with no recorded entry says closing the pull request ends it", [true, false],
    [retry, entered].map((x: any) => x.waits.includes("closing it ends this")));
  for (const state of ["closed", "merged", "removed"]) {
    w.deps.queueTerminal = async () => state;
    const stopped = await line.step(retry, w.deps);
    row("confirmed " + state + " stops queued work without direct merge or deployment",
      ["stopped", false, []], [stopped.state, line.needsCancellation(stopped), w.acts]);
  }
}

{
  const { withdrawPolicyPair, removalEvidence, queueWait } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { writeFileSync } = await import("node:fs");
  const request = "a".repeat(32), head = "b".repeat(40), group = "c".repeat(40), tip = "d".repeat(40);
  const heldAt = new Date(Date.now() - 1000).toISOString(), observed_at = new Date().toISOString();
  const q = { repo: "o/r", change: "1", base: "main", request, head, group, entry: "entry",
    github: { pull: "pull", tip, policy_source: "worker", authority: "signed", requested_at: heldAt } };
  const green = { state: "success", description: "Combined checks passed for the approved base, single member and source tree." };
  const statuses = new Map([[head, { state: "success", description: "docs: VERIFIED, no reviewer needed" }], [group, green]]);
  const writes: string[] = [];
  const original = { pullRequestId: q.github.pull, head, base: q.base, entry: null as string | null, state: "closed" };
  const recover = async (lost = false, seen = original, blocked = "") => !!await withdrawPolicyPair(q, "docs", (sha: string) => sha !== blocked,
    async (sha: string) => ok(statuses.get(sha)), async (sha: string, description: string) => {
      writes.push(sha);
      statuses.set(sha, { state: "failure", description });
      return lost ? unsure : ok(undefined);
    }, async () => ok(seen));
  row("lost failure response waits even with matching readback", false, await recover(true));
  statuses.set(group, green);
  row("late combined success needs another failure after restart", [true, [head, group, group]], [await recover(), [...writes]]);
  statuses.set(group, { ...green, description: "another approval" });
  row("an unrelated green is neither overwritten nor counted", [false, 3], [await recover(), writes.length]);
  const reset = () => {
    writes.length = 0;
    statuses.set(head, { state: "success", description: "docs: VERIFIED, no reviewer needed" });
    statuses.set(group, { ...green, description: `Combined checks passed for queue request ${request}.` });
  };
  for (const seen of [{ ...original, head: tip }, { ...original, state: "open", entry: "replacement" }]) {
    reset();
    row("a changed head or replacement entry cannot hide the old approvals or confirm cancellation",
      [false, [head, group]], [await recover(false, seen), [...writes]]);
  }
  reset();
  row("a competing head approval protects that commit while the original group still turns red",
    [false, [group]], [await recover(false, original, head), [...writes]]);
  reset();
  statuses.set(group, { ...green, description: `Combined checks passed for queue request ${"b".repeat(32)}.` });
  row("a replacement grant on the group is never overwritten", [false, [head]], [await recover(), [...writes]]);
  for (const reason of ["entry missing", "status unreadable", "submission reply lost"]) {
    row(reason + " revalidates before waiting and revokes when approval changes", [false, true, true], [
      (await queueWait(reason, async () => true)).revoke, (await queueWait(reason, async () => false)).revoke,
      (await queueWait(reason, async () => { throw new Error("unknown"); })).revoke]);
  }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  const env = { LOKI_MERGE_QUEUE_EVIDENCE_DIR: process.argv[3]! };
  const message = JSON.stringify(["loki.github.queue.removed.v1", q.repo, q.change, q.github.pull, q.base, tip, head, request, q.entry, group, "removed", observed_at]);
  const signature = sign(null, Buffer.from(message), privateKey).toString("hex");
  writeFileSync(join(process.argv[3]!, request + ".removed.json"), JSON.stringify({ entry: q.entry, observed_at, signature }), { mode: 0o600 });
  row("only the exact signed removal after withdrawal can resolve an open request", [true, null, null, null], [
    !!removalEvidence(q, key, heldAt, env), removalEvidence({ ...q, group: tip }, key, heldAt, env),
    removalEvidence({ ...q, entry: "another" }, key, heldAt, env), removalEvidence(q, key, new Date(Date.now() + 1000).toISOString(), env)]);
}

{
  const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { createHash, generateKeyPairSync, sign } = await import("node:crypto");
  const { execFileSync } = await import("node:child_process");
  const { githubAdapter } = await import(join(ROOT, "loki-ts/src/integrations/github.ts"));
  const { acceptedQueueEntry, checkedQueueWrite, queueEligible, queueFinalMatches, queueReviewsClear, submitQueueRequest } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const { appendShip, queueHold, queueJournal, readShipJournal, shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { repoId } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
  const repo = join(process.argv[3]!, "github-queue");
  mkdirSync(repo, { recursive: true });
  const pinnedOrigin = "https://github.com/o/n.git";
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["remote", "add", "origin", pinnedOrigin], { cwd: repo });
  const recordDir = shipRecordDir(repo);
  const r = fresh(), head = "a".repeat(40), tip = "b".repeat(40), group = "c".repeat(40);
  r.repo = repoId(repo).key;
  r.head = head;
  r.state = "answered";
  r.category = "docs";
  r.status_app_id = 42;
  r.done = [line.mayKey(r)];
  line.writeRecord(recordDir, r);
  const pull = "PR_1", request = "d".repeat(32);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex");
  const permit = "ship-test-allow", requested_at = new Date().toISOString();
  appendShip(recordDir, { id: permit, kind: "alone", at: requested_at, target: null, environment: null, commit: null,
    by: "Lee", data: { act: "allow", category: r.category, rule: 3, repo: r.repo, github_app_id: r.status_app_id,
      queue: { branch: r.base, check_app_id: 43, policy_source: "worker", public_key: key } } });
  const q = { repo: r.repo, change: r.change, head, base: r.base, request,
    github: { pull, tip, authority: JSON.stringify(["ship-test-switch", permit]), requested_at, policy_source: "worker" } };
  const bound = { repoDir: repo, pinnedOrigin, env: { GH_HOST: "github.com" }, change: r.change, head, base: r.base };
  const entry = { id: "MQE_1", state: "AWAITING_CHECKS", pullRequest: { id: pull },
    baseCommit: { oid: tip }, headCommit: { oid: group } };
  const recoveryEnv = { LOKI_MERGE_QUEUE_EVIDENCE_DIR: repo };
  const acceptanceFile = join(repo, request + ".accepted.json");
  let acceptance: string | undefined;
  const entries: typeof entry[] = [], calls: string[] = [];
  const savedHost = join(repo, "enqueue.json");
  const response = () => ({ data: { repository: { nameWithOwner: "o/n", pullRequest: {
    id: pull, number: 1, state: "OPEN", headRefOid: head, baseRefName: r.base,
    isDraft: false, isCrossRepository: false, reviewDecision: null, baseRef: { name: r.base, target: { oid: tip } },
    mergeCommit: null, autoMergeRequest: null, mergeQueue: { id: "MQ_1" }, isInMergeQueue: !!entries.length,
    mergeQueueEntry: entries[0] ?? null,
  } } } });
  const adapter = () => githubAdapter({ gh: async (argv: string[]) => {
    if (argv[3] !== "graphql") throw new Error("Unexpected host operation");
    if (argv.some(v => v.startsWith("query=mutation"))) {
      calls.push("enqueue");
      if (![ `pullRequestId=${pull}`, `head=${head}`, `request=${request}` ].every(v => argv.includes(v)))
        throw new Error("the host must observe the original mutation pins before signing");
      entries.push(entry);
      const observed_at = new Date().toISOString();
      const bytes = JSON.stringify(["loki.github.queue.accepted.v1", q.repo, q.change, pull, q.base,
        tip, head, request, entry.id, "accepted", observed_at]);
      acceptance = JSON.stringify({ entry: entry.id, observed_at, signature: sign(null, Buffer.from(bytes), privateKey).toString("hex") });
      writeFileSync(savedHost, JSON.stringify({ calls, response: response() }), { flag: "wx", mode: 0o600 });
      throw new Error("lost response after the host stored the entry");
    }
    calls.push("read");
    return { code: 0, stderr: "", stdout: JSON.stringify(response()) };
  } });
  let permitted = false;
  const send = (record: any) => submitQueueRequest(recordDir, record, q, () => permitted, () => {},
    () => adapter().enqueuePullRequest({ ...bound, branchTip: tip, pullRequestId: pull, request,
      authorized: () => permitted, recheck: async () => permitted }));
  await send(r);
  row("revoked permission blocks even the first queue write", [], calls);
  permitted = true;
  const lost = await send(r);
  row("GitHub lost response after accepting a single request", [true, 1, q],
    [lost?.unsure, entries.length, queueJournal(recordDir, q)], "lost_enqueue");
  const observers = [], heldActions = [];
  for (let restart = 1; restart <= 2; restart++) {
    const { pid, seen, signed, reopened, actions } = JSON.parse(execFileSync(process.execPath,
      ["--no-install", "--no-env-file", import.meta.path, ROOT, repo, "--queue-observe"], { encoding: "utf8", timeout: 15000 }));
    observers.push(pid);
    heldActions.push(actions);
    row("restart " + restart + " observes the original signed request and one entry",
      [entry.id, group, restart === 2, restart === 1 ? q : { ...q, entry: entry.id }],
      [seen.value.entry, seen.value.entryHead, signed, reopened], restart === 2 ? "signed_entry" : undefined);
    if (restart === 1) {
      row("an observed entry alone cannot recover the lost mutation", false, acceptedQueueEntry(q, key, entry.id, recoveryEnv));
      if (!acceptance) throw new Error("missing signed host transaction");
      writeFileSync(acceptanceFile, acceptance.replace('"entry":', '"entry":"unrelated","entry":'), { mode: 0o600 });
      row("an ambiguous entry receipt is not authority", false, acceptedQueueEntry(q, key, entry.id, recoveryEnv));
      writeFileSync(acceptanceFile, acceptance, { mode: 0o600 });
      row("only the host-observed request and entry can be attached after restart", [true,false,false,false], [
        acceptedQueueEntry(q, key, entry.id, recoveryEnv), acceptedQueueEntry(q, key, "MQE_OTHER", recoveryEnv),
        acceptedQueueEntry({ ...q, head: tip }, key, entry.id, recoveryEnv),
        acceptedQueueEntry({ ...q, github: { ...q.github, requested_at: new Date(Date.now() + 10_000).toISOString() } }, key, entry.id, recoveryEnv)]);
    }
    for (const changed of [{ reviewDecision: "REVIEW_REQUIRED" }, { reviewDecision: "CHANGES_REQUESTED" }, { autoMerge: true },
      { head: tip }, { base: "other" }, { pullRequestId: "PR_2" }])
      row("changed queue eligibility " + JSON.stringify(changed), false,
        queueEligible({ ...seen.value, ...changed }, head, r.base, pull));
    const final = "e".repeat(40), pinned = { ...q, entry: entry.id, group, final };
    const merged = { ...seen.value, state: "merged", mergeCommit: final, branchTip: final, entry: null, entryHead: null,
      entryBase: null, entryState: null };
    row("the exact merged branch tip matches the signed request", true, queueFinalMatches(merged, pinned, final));
    for (const changed of [{ reviewDecision: "REVIEW_REQUIRED" }, { state: "open" }, { mergeCommit: group },
      { branchTip: group }, { head: group }, { pullRequestId: "PR_2" }]) {
      row("changed final queue confirmation " + JSON.stringify(changed), false,
        queueFinalMatches({ ...merged, ...changed }, pinned, final));
    }
  }
  const observedHost = JSON.parse(readFileSync(savedHost, "utf8"));
  row("no automatic resubmission or direct merge", [3, ["read", "enqueue", "read", "read"], response()],
    [new Set([process.pid, ...observers]).size, observedHost.calls, observedHost.response], "two_restarts");
  row("unconfirmed final blocks deployment and direct merge", [[], []], heldActions, "unconfirmed_final");

  const final = "e".repeat(40), tree = "f".repeat(40), other = "1".repeat(40);
  const verifyGroup = (parents: string[], finalTree = tree, revision = group) => githubAdapter({ gh: async (argv: string[]) => {
    const path = argv.find(arg => arg.startsWith("repos/o/n/"));
    let body: object;
    if (path?.includes("/check-runs?")) body = { total_count: 1, check_runs: [
      { id: 81, name: "Loki verify", app: { id: 43 }, head_sha: revision, status: "completed", conclusion: "success" },
    ] };
    else if (path === "repos/o/n/git/commits/" + revision)
      body = { sha: revision, parents: parents.map(sha => ({ sha })), tree: { sha: tree } };
    else if (path === "repos/o/n/git/commits/" + head) body = { sha: head, tree: { sha: tree } };
    else if (path === "repos/o/n/git/commits/" + final) body = { sha: final, tree: { sha: finalTree } };
    else throw new Error("Unexpected queue evidence request");
    return { code: 0, stderr: "", stdout: JSON.stringify(body) };
  } }).queueVerified!({ ...bound, app: 43, revision, final, member: { head, base: tip } });
  row("final queue check requires the approved parents and the delivered tree", [true, false, false, false, false, false], [
    (await verifyGroup([tip, head])).ok,
    (await verifyGroup([tip, other])).ok,
    (await verifyGroup([other, head])).ok,
    (await verifyGroup([tip, head, other])).ok,
    (await verifyGroup([tip, head], other)).ok,
    (await verifyGroup([tip])).ok, // a squash has one parent
  ]);

  const reviewer = (state: string, login = "Reviewer") => ({ state, author: { login }, body: "" });
  const readReviews = (reviews: unknown) => githubAdapter({ gh: async () => ({
    code: 0, stderr: "", stdout: JSON.stringify({ reviews }),
  }) }).reviews(bound);
  const reviewCases = [
    { name: "no review requirement", reviews: [], wanted: true },
    { name: "later approval supersedes the same reviewer", reviews: [
      reviewer("CHANGES_REQUESTED"), reviewer("APPROVED", "reviewer")], wanted: true },
    { name: "dismissed review is no longer a change request", reviews: [reviewer("DISMISSED")], wanted: true },
    { name: "plain comment does not erase a change request", reviews: [
      reviewer("CHANGES_REQUESTED"), reviewer("COMMENTED")], wanted: false },
    { name: "one reviewer cannot clear another reviewer's request", reviews: [
      reviewer("CHANGES_REQUESTED"), reviewer("APPROVED", "another")], wanted: false },
    { name: "later change request supersedes a prior approval", reviews: [
      reviewer("APPROVED"), reviewer("CHANGES_REQUESTED")], wanted: false },
    { name: "unreadable review result keeps the queue held", reviews: null, wanted: false },
  ];
  for (const {name, reviews, wanted} of reviewCases)
    row("Queue review gate: " + name, wanted, queueReviewsClear(await readReviews(reviews)));
  for (const when of ["before green", "after green"]) {
    let writes = 0;
    const policy = await checkedQueueWrite(async posted => {
      const adverse = (when === "before green" && !posted) || (when === "after green" && posted);
      return queueReviewsClear(await readReviews(adverse ? [reviewer("CHANGES_REQUESTED")] : [])) ? "current" : "changed";
    }, () => true, () => true, async () => { writes++; return ok(undefined); });
    row("a host review can supersede the combined policy " + when,
      ["changed", when === "before green" ? 0 : 1], [policy.state, writes]);
  }

  for (const scenario of ["current", "rebuilt", "late-check-loss", "response-lost", "withdrawn", "withdrawn-before"]) {
    const actions: string[] = [];
    let current = true;
    const checked = await checkedQueueWrite(async (posted) => {
      actions.push(posted ? "check again" : "check");
      const proof = await verifyGroup(posted && scenario === "late-check-loss" ? [tip, other] : [tip, head]);
      const observedHead = scenario === "rebuilt" ? other : group;
      if ((posted && scenario === "withdrawn") || scenario === "withdrawn-before") current = false;
      return observedHead !== group ? "rebuilt" : proof.ok ? "current" : "changed";
    }, () => { actions.push("reserve"); return true; }, () => current, async () => {
      actions.push("post");
      return scenario === "response-lost" ? unsure : ok(undefined);
    });
    row("first combined status keeps current candidate and authority: " + scenario,
      scenario === "rebuilt" ? ["rebuilt", ["check"]]
        : scenario === "withdrawn-before" ? ["changed", ["check"]]
        : [["late-check-loss", "withdrawn"].includes(scenario) ? "changed" : "posted", ["check", "reserve", "post", "check again"]],
      [checked.state, actions]);
    if (scenario === "current" && checked.state === "posted" && checked.result.ok) {
      const accepted = queueJournal(recordDir, q);
      if (accepted?.entry !== entry.id || accepted.group || accepted.final) throw new Error("Missing signed queue acceptance");
      queueJournal(recordDir, { ...accepted, group }, true);
    }
    if (scenario === "response-lost")
      row("an ambiguous write keeps the reserved original status for lookup", false, checked.state === "posted" ? checked.result.ok : null);
  }

  const checkedReplacement: string[] = [];
  const replacement = await checkedQueueWrite(async () => {
    checkedReplacement.push(other);
    return (await verifyGroup([tip, head], tree, other)).ok ? "current" : "changed";
  }, () => true, () => true, async () => { checkedReplacement.push("status:" + other); return ok(undefined); });
  row("a rebuilt revision gets its own fresh proof before its status is posted",
    ["posted", [other, "status:" + other, other]], [replacement.state, checkedReplacement]);

  const hostFile = join(repo, "host.json");
  const combined = { state: "success", description: `Combined checks passed for queue request ${request}.` };
  const host = {
    pr: { pullRequestId: pull, head, base: r.base, state: "open", entry: entry.id, branchTip: tip, autoMerge: false },
    statuses: { [head]: { state: "success", description: "docs: VERIFIED, no reviewer needed" }, [group]: combined },
    writes: [],
  };
  writeFileSync(hostFile, JSON.stringify(host));
  const recover = () => JSON.parse(execFileSync(process.execPath,
    ["--no-install", "--no-env-file", import.meta.path, ROOT, repo, "--queue-recovery"], { encoding: "utf8", timeout: 15000 }));
  const first = recover();
  row("first worker withdraws both statuses and waits for removal", ["answered", request, true], first.slice(1));
  const held = queueHold(readShipJournal(recordDir).lines, r.change);
  const heldHost = JSON.parse(readFileSync(hostFile, "utf8"));
  row("withdrawal is recorded before terminal confirmation", [true, [[head, "failure"], [group, "failure"]]],
    [!!held, heldHost.writes], "withdrawn_both");
  heldHost.pr.entry = null;
  heldHost.statuses[group] = combined; // The original success arrives after the failure.
  writeFileSync(hostFile, JSON.stringify(heldHost));
  const observed = new Date().toISOString();
  const removal = JSON.stringify(["loki.github.queue.removed.v1", r.repo, r.change, pull, r.base, tip,
    head, request, entry.id, group, "removed", observed]);
  writeFileSync(join(repo, request + ".removed.json"), JSON.stringify({ entry: entry.id, observed_at: observed,
    signature: sign(null, Buffer.from(removal), privateKey).toString("hex") }), { mode: 0o600 });
  const second = recover();
  row("a second process clears the late success and stops the original signed request",
    [true, "stopped", request, false, [[head, "failure"], [group, "failure"], [group, "failure"]]],
    [new Set([process.pid, first[0], second[0]]).size === 3, ...second.slice(1), JSON.parse(readFileSync(hostFile, "utf8")).writes], "late_success");
  const terminal = readShipJournal(recordDir);
  row("exactly one host entry and one signed terminal outcome",
    [1, true, [[true, head, r.repo, r.change, request, pull, "removed", entry.id, group, r.base, tip, createHash("sha256").update(removal).digest("hex")]]],
    [entries.length, terminal.complete, terminal.lines.filter(l => l.data.act === "queue_terminal").map(({ trusted, commit, data: d }) =>
      [trusted, commit, d.repo, d.change, d.request, d.pull, d.state, d.entry, d.group, d.base, d.tip, d.proof])], "signed_removal");

  const { queueAuthority, queueHeadProof, queuePolicyIdentity } = await import(join(ROOT, "loki-ts/src/ship/merge_policy.ts"));
  const { productionPolicy } = await import(join(ROOT, "loki-ts/src/ship/targets.ts"));
  const { yesTo } = await import(join(ROOT, "loki-ts/src/ship/environments.ts"));
  mkdirSync(join(repo, ".loki"), { recursive: true });
  writeFileSync(join(repo, ".loki", "policies.json"), JSON.stringify({ production: { merge_without_review: ["docs"], targets: [{
    name: "web", provider: "rehearsal", health_path: "/health", environments: ["preview", "staging", "production"],
    url: { preview: "http://127.0.0.1:1/preview", staging: "http://127.0.0.1:1/staging", production: "http://127.0.0.1:1/production" },
  }] } }));
  const target = productionPolicy(repo).targets[0]!;
  const stamp = (id: string, kind: "deliver" | "alone", by: string | null, data: Record<string, unknown>, commit: string | null = null) =>
    appendShip(recordDir, { id, kind, at: new Date().toISOString(), target: null, environment: null, commit, by, data });
  const enable = (id: string) =>
    stamp(id, "deliver", "Lee", { act: "on", targets: ["web"], target_sha256: [yesTo(target).setup] });
  const allow = (id: string) => stamp(id, "alone", "Lee", { act: "allow", category: "docs", rule: 3, repo: r.repo,
    github_app_id: r.status_app_id, queue: { branch: r.base, check_app_id: 43, policy_source: "worker", public_key: key } });
  const headApproval = { ...r, change: "2", queue_request: undefined, receipt_pin: "1".repeat(64), customer_base: tip };
  enable("ship-test-switch-first");
  const generation = queuePolicyIdentity(repo, process.env, headApproval);
  if (!generation) throw new Error("Missing synthetic queue status generation");
  row("an unsigned local cache cannot authorize the first enqueue under a signed queue permit", [null, null], [
    queueAuthority(repo, process.env, headApproval), queueAuthority(repo, process.env, { ...headApproval, queue_approval: generation }),
  ]);
  stamp("ship-test-head-green", "deliver", null, queueHeadProof(headApproval, generation), head);
  const approved = { ...headApproval, queue_approval: generation };
  row("the exact signed head status can reach enqueue only on its original generation", [generation, null], [
    queueAuthority(repo, process.env, approved), queueAuthority(repo, process.env, { ...approved, receipt_pin: "2".repeat(64) }),
  ]);
  stamp("ship-test-withdraw-policy", "alone", "Lee", { act: "take_back", category: "docs" });
  row("a withdrawn permit invalidates head approval", null, queueAuthority(repo, process.env, approved));
  allow("ship-test-replaced-permit");
  const nextGeneration = queuePolicyIdentity(repo, process.env, approved);
  row("an identical regrant cannot transfer the original head status", [null, null], [
    queueAuthority(repo, process.env, approved),
    queueAuthority(repo, process.env, { ...approved, queue_approval: nextGeneration ?? undefined }),
  ]);
  if (!nextGeneration) throw new Error("Missing replacement queue status generation");
  stamp("ship-test-head-regreen", "deliver", null, queueHeadProof(approved, nextGeneration), head);
  const reapproved = { ...approved, queue_approval: nextGeneration };
  row("the new permit needs fresh signed evidence", nextGeneration, queueAuthority(repo, process.env, reapproved));
  enable("ship-test-switch-second");
  row("re-enabling delivery also invalidates an unsubmitted head status", null, queueAuthority(repo, process.env, reapproved));
}

{
  const { mkdirSync } = await import("node:fs");
  const recordDir = join(process.argv[3]!, "queue-rehearsal");
  mkdirSync(recordDir, { recursive: true });
  const w = world(), r = fresh(), revision = "b".repeat(40);
  r.head = "a".repeat(40);
  r.state = "answered";
  r.done = [line.mayKey(r)];
  w.look = { ...w.look, head: r.head, base: r.base } as typeof w.look;
  let entry: any, visible = false, authorized = true;
  w.deps.rehearsalQueue = {
    system: "stand-in", recordDir, authorized: () => authorized,
    submit: async (request: any) => {
      w.acts.push("enqueue");
      entry = { ...request, entry: "q1", group: "c".repeat(40) };
      throw new Error("lost response");
    },
    lookup: async () => visible ? structuredClone(entry) : null,
  };
  const restart = () => line.step(structuredClone(w.saved), w.deps);
  await line.step(r, w.deps);
  // A stale delivery file must not resubmit even without its local request field.
  w.saved = structuredClone(r);
  await restart();
  visible = true;
  const recovered = await restart();
  row("queue restart observes exactly one entry", [["enqueue"], "q1", entry.group], [w.acts, recovered.queue_request?.entry, recovered.queue_request?.group]);
  w.look = { ...w.look, state: "merged", merge_commit: revision, base: r.base } as typeof w.look;
  await restart();
  entry.final = revision;
  entry.branch_tip = "d".repeat(40);
  await restart();
  entry.branch_tip = revision;
  authorized = false;
  await restart();
  authorized = true;
  const group = entry.group;
  entry.group = "e".repeat(40);
  await restart();
  row("unknown final, different branch tip, revoked grant and replaced group hold", ["enqueue"], w.acts);
  entry.group = group;
  await restart();
  entry.branch_tip = undefined;
  await restart();
  row("lost branch confirmation after merge blocks deployment", ["enqueue"], w.acts);
  entry.branch_tip = revision;
  await restart();
  row("only the confirmed final revision can deploy", ["enqueue","deploy_preview"], w.acts);
}

{
  // a queue merge that later members landed on: it stays ours only on the first-parent line, with our paths untouched
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { mergeStands } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const origin = join(process.argv[3]!, "stands-origin"), repo = join(process.argv[3]!, "stands-clone");
  mkdirSync(origin, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: origin, encoding: "utf8" }).trim();
  const commit = (path: string, text: string) => { writeFileSync(join(origin, path), text); git("add", path); git("commit", "-qm", path); return git("rev-parse", "HEAD"); };
  git("init", "-q", "-b", "main");
  const base = commit("base.txt", "base");
  git("checkout", "-qb", "ours"); commit("ours.txt", "ours");
  git("checkout", "-q", "main"); git("merge", "-q", "--no-ff", "-m", "F", "ours");
  const final = git("rev-parse", "HEAD");
  execFileSync("git", ["clone", "-q", origin, repo]);
  const at = () => mergeStands(repo, "main", base, final);
  const atTip = at();
  commit("theirs.txt", "theirs");
  const later = at();
  commit("ours.txt", "undone"); commit("ours.txt", "ours");
  const touched = at();
  git("reset", "-q", "--hard", base); commit("other.txt", "forced");
  const forced = at();
  git("merge", "-q", "--no-ff", "-m", "F inside", final);
  const inside = at();
  git("reset", "-q", "--hard", base); git("merge", "-q", "--squash", "ours"); git("commit", "-qm", "squash");
  row("a merged queue member stands after a later member, not after a same-path change, force push, side merge or squash",
    ["stands", "stands", "touched", "gone", "gone", "gone"], [atTip, later, touched, forced, inside, at()]);
}

{
  const { githubAdapter } = await import(join(ROOT, "loki-ts/src/integrations/github.ts"));
  // the adapter asks gh only about a checkout whose own origin is the pinned one
  const { execFileSync } = await import("node:child_process"), { mkdtempSync } = await import("node:fs"), { tmpdir } = await import("node:os");
  const origin = mkdtempSync(join(tmpdir(), "queued-"));
  execFileSync("git", ["init", "-q", origin]);
  execFileSync("git", ["-C", origin, "config", "remote.origin.url", "https://github.com/o/n.git"]);
  const ask = { repoDir: origin, pinnedOrigin: "https://github.com/o/n.git", env: {}, change: "7" };
  const host = (queue: boolean | null) => githubAdapter({ gh: async (argv: string[]) => {
    if (argv[1] === "graphql") return { code: queue === null ? 1 : 0, stderr: "", stdout: JSON.stringify({ data: { repository: { pullRequest: { isInMergeQueue: queue } } } }) };
    return { code: 0, stderr: "", stdout: argv[1] === "view" ? JSON.stringify({ state: "OPEN", autoMergeRequest: null }) : "" };
  } });
  const seen = await Promise.all([true, false, null].map(async q => [await host(q).mergeState(ask), await host(q).disarmMerge(ask)]));
  row("a queued change reads as armed and is not reported as taken back; an unread queue is neither", [[true, false], [false, true], [null, false]],
    seen.map(([state, back]: any) => [state.ok ? state.value.armed : null, back.ok]));
}

{
  // a held deploy keeps the record open until a person accepts it or takes it back
  const run = async (end: "accepted" | "gone") => {
    const w = world(), r = fresh();
    let answer: "waiting" | "accepted" | "gone" = "waiting";
    r.state = "merged"; r.merge_commit = "c".repeat(40); r.targets = ["app"];
    w.deps.deploy = async () => ({ ok: true, value: { end: "held", say: "held for you", deploy: "d1" } });
    w.deps.held = () => answer;
    const first = await line.step(r, w.deps);
    const again = await line.step(structuredClone(first), w.deps);
    const open = [again.state, again.held?.deploy];
    answer = end;
    const last = await line.step(again, w.deps);
    return [...open, last.state, last.held ?? null];
  };
  row("a held deploy waits, goes on when accepted and ends when taken back",
    [["merged", "d1", "preview", null], ["merged", "d1", "stopped", null]], [await run("accepted"), await run("gone")]);
}

for (const armed_head of ["aaa", null]) {
  const w = world();
  w.on = false;
  w.deps.withdrawStatus = async (head: string) => { w.acts.push(head); return ok(undefined); };
  const r = await line.step({ ...fresh(), state: "armed", head: null, armed_head, withdraw_status: true }, w.deps);
  row("a missing head cannot suppress cancellation of the PR, armed head " + armed_head,
    armed_head ? [["aaa", "disarm"], false] : [["disarm"], true], [w.acts, line.needsCancellation(r)]);
}

for (const on of [true, false]) for (const lost of [true, false]) {
  const w = world();
  w.on = on;
  if (lost) w.cut = "disarm";
  w.look.state = "merged";
  w.look.merge_commit = "already-merged";
  w.deps.withdrawStatus = async () => ok(undefined);
  const r = await line.step({ ...fresh(), state: "armed", armed_head: "aaa", withdraw_status: true }, w.deps);
  const after = await line.step(r, w.deps);
  row("a merge before withdrawal is recorded and cannot deploy while " + (on ? "on" : "off") + (lost ? " with a lost reply" : " despite a successful cancellation reply"),
    ["stopped", "already-merged", ["merged", "stopped"], ["disarm"]],
    [after.state, after.merge_commit, after.steps.map((s: any) => s.act ?? s.state), w.acts]);
}

{
  const w = world();
  const before = await armed(w);
  w.on = false;
  w.unreadable = true;
  const waiting = await line.step(before, w.deps);
  row("a successful disarm with an unreadable host still needs confirmation", [true, true],
    [line.needsCancellation(waiting), waiting.waits.includes("not confirmed")]);
  w.unreadable = false;
  const stopped = await line.step(waiting, w.deps);
  row("the next pass finishes a confirmed cancellation", ["stopped", null], [stopped.state, stopped.armed_head]);
}

for (const outage of [true,false]) {
  const w = world();
  let r = await armed(w);
  w.acts.length = 0;
  w.on = false;
  w.unreadable = outage;
  if (!outage) w.die = "disarm";
  try { r = await line.step(r, w.deps); } catch { r = w.saved; }
  w.on = true;
  w.die = false;
  w.unreadable = false;
  let reads = 0;
  w.deps.look = async () => {
    if (++reads === 1 && !outage) return ok({...w.look, state:"open", armed:true});
    merge(w);
    return ok({...w.look});
  };
  r = await walk(w,r,"stopped",3);
  row("switch-on cannot bypass a pending cancellation after " + (outage ? "an outage" : "a worker restart"),
    ["stopped", "ccc", outage ? ["disarm"] : ["disarm","disarm"]], [r.state,r.merge_commit,w.acts]);
}
for (const stop of ["during cancellation", "after the merge was recorded", "after confirmed cancellation"]) {
  const w = world();
  let r = await armed(w);
  w.acts.length = 0;
  w.on = false;
  merge(w);
  if (stop === "during cancellation") w.die = "disarm";
  if (stop === "after the merge was recorded") {
    w.cut = "disarm";
    const save = w.deps.save;
    w.deps.save = (record: any) => {
      save(record);
      if (record.merge_commit === "ccc") throw new Error("killed");
    };
  }
  try {
    r = await line.step(r, w.deps);
  } catch (e) {
    if ((e as Error).message !== "killed") throw e;
    r = w.saved;
  }
  w.on = true;
  w.die = false;
  w.deps.save = (record: any) => { w.saved = structuredClone(record); };
  r = await walk(w, r, "stopped", 3);
  row("a host merge during switch-off stays stopped on restart " + stop, ["stopped", "ccc", ["disarm"]],
    [r.state, r.merge_commit, w.acts]);
}

for (const outage of [true, false]) {
  const w = world();
  w.look.armed = true;
  w.unreadable = outage;
  w.deps.withdrawStatus = async () => ok(undefined);
  w.deps.disarm = async () => ok(undefined);
  const pending = await line.step({ ...fresh(), state: "armed", head: "aaa", armed_head: "aaa", withdraw_status: true, recheck_host: true }, w.deps);
  row("unconfirmed cancellation cannot enable another merge when the host " + (outage ? "is unavailable" : "still shows an arm"),
    [true, "aaa", true], [line.needsCancellation(pending), pending.armed_head, pending.recheck_host]);
  w.unreadable = false;
  w.look.armed = false;
  const clear = await line.step(pending, w.deps);
  row("confirmed cancellation allows fresh verification after " + (outage ? "outage" : "delayed cancellation"),
    ["up_to_date", null, false, false], [clear.state, clear.armed_head, line.needsCancellation(clear), !!clear.recheck_host]);
}

{
  const w = world();
  const r = await watched(w);
  row("happy path to live", ["watching", true, 1], [r.state, r.live_at !== null, line.actsByPerson(r)]);
}
{
  const w = world();
  const r = await watched(w);
  w.now = Date.parse(r.watch_until) + 60_000;
  const unknown = await line.step(r, w.deps);
  w.there = true;
  const seen = await line.step(unknown, w.deps);
  row("the end of a watch needs an observed build", ["watching", true, "stayed"], [unknown.state, !!unknown.waits, seen.state]);
}
for (const method of ["look", "rules"]) {
  const w = world();
  const r = await armed(w);
  w.deps[method] = async () => { throw new Error("unreadable"); };
  const after = await line.step(r, w.deps).catch(() => r);
  row("an exception reading " + method + " also disarms", ["answered", null, false], [after.state, after.armed_head, w.look.armed]);
}
{
  const w = world();
  const absent = { ok: false, unsupported: true, retryable: false, reason: "web has no staging." };
  w.deps.deploy = async (env: string) => env === "preview" ? ok({ end: "accepted" }) : absent;
  w.deps.yes = () => ({ ...absent, reason: "web has no production." });
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "stopped");
  row("a preview alone claims neither staging nor production", ["stopped", null, false], [r.state, r.live_at, r.steps.some((s: any) => s.undo === "take_back_staging" || /is running on staging|is live|went live/.test(s.say))]);
}
{
  const w = world();
  w.deps.yes = () => ({ ok: false, unsupported: true, retryable: false, reason: "web has no production." });
  const r = await watched(w);
  row("a staging-only change is watched as staging", ["watching", null, true], [r.state, r.live_at, /staging/.test(line.stateSay(r))]);
}
{
  const w = world();
  let r = await watched(w);
  w.there = false;
  r = await line.step(r, w.deps);
  row("a rollback outside delivery ends the watch", ["stopped", true], [r.state, line.stateSay(r).includes("no longer")]);
}
{
  const w = world();
  let r = await armed(w);
  w.look = { ...w.look, state: "merged", merge_commit: null, armed: false };
  w.acts.length = 0;
  r = await walk(w, r, "watching");
  row("a merge whose commit cannot be read holds and builds nothing", [null, "The merged commit could not be read.", []], [r.merge_commit, r.waits, w.acts]);
  merge(w);
  w.look.merged_by = "the account that armed it";
  w.yes = "Ana";
  r = await walk(w, r, "watching");
  row("and goes on at the next pass once the host says the commit, naming nobody for a merge Loki armed", ["watching", "ccc", null], [r.state, r.merge_commit, r.merged_by]);
}
{
  const w = world();
  w.look.checks = "red";
  const r = await line.step(fresh(), w.deps);
  row("a red check is answered", ["answering", ["answer"]], [r.state, w.acts]);
}
for (const gate of ["head", "look", "rules", "status", "disabled"]) {
  const w = world();
  let r = await armed(w);
  if (gate === "head") w.look.head = null;
  if (gate === "look") w.unreadable = true;
  if (gate === "rules") w.deps.rules = async () => unsure;
  if (gate === "status" || gate === "disabled") w.deps.rules = async () => ok({ requires_status: gate !== "status", auto_merge: gate !== "disabled", say: "The rule changed." });
  r = await line.step(r, w.deps);
  row(`losing ${gate} after arming disarms without waiting for the host to merge`, [null, false, "disarm"], [r.armed_head, w.look.armed, w.acts.at(-1)]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.look.head = null;
  r = await walk(w, r, "armed", 4);
  row("an unreadable head cannot reuse the last tip", [false, false], [w.look.armed, w.acts.includes("arm")]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.checks = "red";
  r = await line.step(r, w.deps);
  w.look.checks = "green";
  w.deps.journeys = async () => ok({ may: false, reasons: ["A journey failed."] });
  r = await walk(w, r, "waiting_for_merge", 8);
  row("a failed journey replaces an earlier yes for this same head", ["waiting_for_merge", false, false], [r.state, w.look.armed, r.done.includes(line.mayKey(r))]);
}
{
  const w = world();
  w.cut = "arm";
  let r = await walk(w, fresh(), "armed", 3);
  w.look.head = "changed";
  r = await line.step(r, w.deps);
  row("a cut arm that lands on a moved branch is disarmed immediately", ["opened", null, false], [r.state, r.armed_head, w.look.armed]);
}
{
  const w = world();
  w.look.checks = "red";
  let tried = true;
  w.deps.answer = async () => { w.acts.push("answer"); return ok({ head: null, usd: 1, left: 1, unfinished: { tried } }); };
  let r = fresh();
  for (let i = 0; i < 8; i++) r = await line.step(r, w.deps);
  row("an answer that never finishes is tried three times, its cost counts and it says so twice", [3, 3, 3, 2, true], [w.acts.length, r.spent_usd, w.spent, new Set(w.told).size, /tried 3 times/.test(r.waits ?? "")]);
  w.look.head = "ddd";
  for (let i = 0; i < 6; i++) r = await line.step(r, w.deps);
  row("a new head is answered again, three times at most", 6, w.acts.length);
  w.look.head = "eee";
  tried = false;
  for (let i = 0; i < 5; i++) r = await line.step(r, w.deps);
  row("a run that a person stopped, or that never started, is no failed try", [11, false], [w.acts.length, /tried 3 times/.test(r.waits ?? "")]);
}
{
  const w = world();
  w.look.behind = true;
  const r = await walk(w, fresh(), "answered");
  row("a branch behind is updated before the answer", ["answered", ["answer", "updated", "post_answer"]], [r.state, w.acts]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.head = "ddd";
  r = await line.step(r, w.deps);
  row("a head that moved after arming disarms", ["opened", null, "disarm"], [r.state, r.armed_head, w.acts.at(-1)]);
}
{
  const w = world();
  w.may = false;
  const r = await walk(w, fresh(), "waiting_for_merge");
  row("no confirmed journey means not armed", ["waiting_for_merge", false], [r.state, w.acts.includes("arm")]);
  row("waiting for a merge does not repeat the reason said one step before", true, r.steps.at(-1).say !== r.steps.at(-2).say);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.die = "arm";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  r = await line.step(w.saved, w.deps);
  row("a kill between intent and act does not act twice", [1, "answered"], [w.acts.filter((a) => a === "arm").length, r.state]);
}
{
  const w = world();
  w.unreadable = true;
  const r = await line.step(fresh(), w.deps);
  row("an unreadable signal holds", ["opened", "The host did not answer clearly.", 0], [r.state, r.waits, w.acts.length]);
}
{
  const w = world();
  w.limit = 0;
  w.look.checks = "red";
  await line.step(fresh(), w.deps);
  const before = [...w.acts];
  w.look.checks = "green";
  const r = await watched(w);
  w.live = false;
  w.acts.length = 0;
  await line.step(r, w.deps);
  row("a reached money limit starts no run, and what is live is still watched", [[], [], 1], [before, w.acts, w.told.filter((t) => t.startsWith(line.LIVE_FAILS)).length]);
}
{
  const w = world();
  let r = await begun(w);
  r = await walk(w, r, "taken_back");
  row("a take-back that had begun goes on in order", ["taken_back", ["take_back", "revert", "take_kind_back", "pause"]], [r.state, w.acts]);
  const says: string[] = r.steps.slice(-4).map((x: any) => x.say);
  row("each act of a take-back has its own sentence", [4, true, true], [new Set(says).size, says[0]!.includes("took the build back from production of web"), says.at(-1)!.includes("delivery of this repository is paused")]);
}
{
  const w = world();
  const r = await walk(w, fresh(), "answered");
  w.acts.length = 0;
  w.asked = 0;
  w.offAfter = 1;
  await line.step(r, w.deps);
  row("delivery read as off before an act means no act", [], w.acts);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "live");
  row("production is never reached without a yes", ["waiting_for_yes", false], [r.state, w.acts.includes("deploy_production")]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.cut = "arm"; // the answer to the arm is lost, and the merge is armed
  r = await line.step(r, w.deps);
  w.on = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  const held = [line.ended(r), line.mayBeArmed(r)];
  w.cut = null;
  r = await line.step(r, w.deps);
  row("off never leaves a merge armed, also one whose arm was cut off", [[false, true], "stopped", false], [held, r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  w.on = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  row("off after the host merged stops and keeps the revert", ["stopped", "ccc", true], [r.state, r.merge_commit, r.steps.some((s: any) => line.undoOf(r, s.n) === "revert")]);
}
{ // plant: afterKill hands every still armed cancellation to switchedOff
  const w = world();
  let r = await armed(w);
  w.acts.length = 0;
  w.may = false;
  w.die = "disarm";
  try { r = await line.step(r, w.deps); } catch { r = w.saved; }
  w.die = false;
  r = await line.step(r, w.deps);
  row("a cancellation cut off while delivery is on is asked again and the change stays watched",
    ["opened", null, false, 2], [r.state, r.armed_head, w.look.armed, w.acts.filter((a) => a === "disarm").length]);
}
{ // plant: a repeated cancellation trusted without a second look
  const w = world();
  let r = await armed(w);
  w.may = false;
  w.die = "disarm";
  try { r = await line.step(r, w.deps); } catch { r = w.saved; }
  w.die = false;
  const disarm = w.deps.disarm, look = w.deps.look;
  let merged = false;
  w.deps.disarm = async (x: any) => { const done = await disarm(x); merged = true; return done; };
  w.deps.look = async (x: any) => { const seen = await look(x); return merged && seen.ok ? { ok: true, value: { ...seen.value, state: "merged", armed: false, merge_commit: "ccc" } } : seen; };
  r = await line.step(r, w.deps);
  row("a host that merged while the cancellation was asked again stops the deploy", ["stopped", "ccc"], [r.state, r.merge_commit]);
}
{
  const w = world();
  const r = await walk(w, fresh(), "answered");
  w.deps.arm = async () => { w.acts.push("arm"); w.look.armed = true; w.on = false; return ok(undefined); };
  const after = await line.step(r, w.deps);
  row("turned off while the host arms disarms at once", ["stopped", false], [after.state, w.look.armed]);
}
for (const arm of [false, true]) {
  const w = world(), told: string[] = [];
  let taken = false;
  w.deps.withdrawStatus = async (head: string) => { told.push(head); return taken ? ok(undefined) : refused; };
  const approved = arm ? await armed(w) : await walk(w, fresh(), "answered");
  w.on = false;
  const held = await line.step(approved, w.deps);
  row(`off keeps a posted yes until the host takes it back, ${arm ? "armed" : "not armed"}`, [false, true, true, false],
    [line.ended(held), line.needsCancellation(held), held.withdraw_status === true, held.done.includes(line.mayKey(held))]);
  taken = true;
  w.on = true; // permission given back before the withdrawal got through
  const before = w.acts.filter((a) => a === "arm").length;
  const after = await line.step(held, w.deps);
  row(`a permission given back does not revive the earlier yes, ${arm ? "armed" : "not armed"}`, [["aaa", "aaa"], false, false, before],
    [told, after.done.includes(line.mayKey(after)), after.withdraw_status === true, w.acts.filter((a) => a === "arm").length]);
}
for (const [what, change] of [["a remark", { open_remarks: 1 }], ["a red check", { checks: "red" }], ["another base", { base: "other" }]] as const) {
  const w = world();
  let r = await armed(w);
  Object.assign(w.look, change);
  r = await line.step(r, w.deps);
  row(`${what} after arming disarms`, ["opened", false], [r.state, w.look.armed]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.look.checks = "pending";
  r = await line.step(r, w.deps);
  row("nothing is armed while checks run", ["answered", false], [r.state, w.acts.includes("arm")]);
  w.deps.mergeTurn = () => false;
  w.look.checks = "green";
  r = await line.step(r, w.deps);
  const waited = r.state;
  w.deps.mergeTurn = () => true;
  r = await line.step(r, w.deps);
  row("a change that waited its turn is armed later", ["answered", "armed"], [waited, r.state]);
}
{
  const w = world();
  w.deps.sealed = async () => ok({ verified: false, why: "Not verified." });
  let r = await walk(w, fresh(), "up_to_date");
  r = await line.step(r, w.deps);
  const held = r.state;
  w.look.head = "ddd";
  r = await line.step(r, w.deps);
  row("a build that is not verified holds, and its next commit is seen", ["up_to_date", "opened", "ddd"], [held, r.state, r.head]);
}
{
  const w = world();
  let r = await begun(w);
  w.cut = "take_back";
  r = await walk(w, r, "stopped");
  row("a take-back the target refuses still reaches the pause, and says so", [["take_back", "revert", "take_kind_back", "pause"], true], [w.acts, String(r.waits).includes("could not take all of this change back")]);
}
{
  const w = world();
  const firsts: unknown[] = [];
  const real = w.deps.journeys;
  w.deps.journeys = async (at: string, first?: boolean) => (at === "live" && firsts.push(first === true), real(at));
  let r = await watched(w);
  r = await line.step(r, w.deps);
  row("only the look before a production deploy may find the place empty", ["watching", true, false], [r.state, firsts[0], firsts.at(-1)]);
}
{
  const w = world();
  let r = fresh();
  r.targets = [];
  r = await walk(w, r, "armed");
  merge(w);
  r = await walk(w, r, "stopped");
  row("no target stops after the merge", ["stopped", false], [r.state, w.acts.some((a) => a.startsWith("deploy"))]);
}
{
  const w = world();
  w.limit = 5;
  w.look.checks = "red";
  w.deps.answer = async () => { w.acts.push("answer"); w.look.head = `h${w.acts.length}`; return ok({ head: w.look.head, usd: null, left: 1 }); };
  let r = await line.step(fresh(), w.deps);
  r = await line.step(r, w.deps);
  row("a cost nobody measured starts no second run under a limit", [1, true], [w.acts.length, String(r.waits).includes("could not be measured")]);
}
{
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "merged");
  w.die = true;
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  const unknown = await line.step(w.saved, w.deps);
  w.there = true;
  r = await line.step(unknown, w.deps);
  row("a deploy that was cut off is recorded from the signed record, never repeated", ["merged", "preview", 1], [unknown.state, r.state, w.acts.filter((a) => a === "deploy_preview").length]);
}
// a kind that was taken back, and an answer that cannot be read
{
  const w = world();
  let r = await armed(w);
  w.may = false;
  w.acts.length = 0;
  r = await line.step(r, w.deps);
  row("a kind taken back while a merge is armed disarms at the next look", ["waiting_for_merge", null, false, true], [r.state, r.armed_head, w.look.armed, w.acts.includes("post_answer")]);
  w.may = true;
  r = await line.step(r, w.deps);
  row("and it is not armed again by itself", ["waiting_for_merge", false], [r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  w.deps.mergeAnswer = async () => { throw new Error("no answer"); };
  r = await line.step(r, w.deps);
  row("a merge answer that cannot be read disarms", ["answered", null, false], [r.state, r.armed_head, w.look.armed]);
}
{
  const w = world();
  let r = await walk(w, fresh(), "answered");
  w.may = false;
  r = await line.step(r, w.deps);
  row("a kind taken back between the answer and the arm is not armed", ["waiting_for_merge", false], [r.state, w.acts.includes("arm")]);
}
{
  const w = world();
  let r = await armed(w);
  w.may = false;
  w.cut = "disarm";
  r = await line.step(r, w.deps);
  const held = [r.state, w.look.armed];
  w.cut = null;
  r = await line.step(r, w.deps);
  row("a disarm the host refused is asked for again", [["armed", true], "waiting_for_merge", false], [held, r.state, w.look.armed]);
}
{
  const w = world();
  let r = await armed(w);
  w.look.armed = false;
  w.acts.length = 0;
  r = await line.step(r, w.deps);
  row("a merge a person disarmed on the host is said, and holds no other change up", ["waiting_for_merge", null, true, false], [r.state, r.armed_head, line.stateSay(r).includes("disarmed on the code host"), line.mayBeArmed(r)]);
  w.look.checks = "red"; // the same commit goes round again
  w.deps.answer = async () => { w.look.checks = "green"; return ok({ head: "aaa", usd: 0, left: 0 }); };
  r = await line.step(r, w.deps);
  r = await walk(w, r, "waiting_for_merge");
  row("and that commit is never armed again by Loki", ["waiting_for_merge", "aaa", false], [r.state, r.head, w.acts.includes("arm")]);
}
// Only two consecutive, fresh failures on the observed deployment may start a take-back.
{
  const interval = 10 * 60_000;
  const failure = { target: "web", environment: "production", build: "ccc", scope: "c".repeat(64), ids: ["cart"], why: null };
  const wrong = (at: number) => ok({ may: false, reasons: ["Cart failed."], fails: [failure], looked_at: new Date(at).toISOString() });
  for (const mode of ["interrupted", "recorded", "partial", "healthy", "unknown", "unrelated"]) {
    const w = world();
    let r = await armed(w);
    merge(w);
    r = await walk(w, r, "waiting_for_yes");
    w.yes = "Ana";
    w.acts.length = 0;
    if (mode === "interrupted" || mode === "recorded") {
      w.die = "deploy_production";
      try { await line.step(r, w.deps); } catch (e) { if ((e as Error).message !== "killed") throw e; }
      w.die = false;
      w.there = true;
      r = await line.step(w.saved, w.deps);
      if (mode === "recorded") r.state = "waiting_for_yes"; // A worker using the old recovery order saved this state.
      w.deps.journeys = async () => wrong(w.now);
      for (let i = 0; i < 3 && !r.live_fail; i++) r = await line.step(r, w.deps);
      const deployed = r.steps.filter((s: any) => s.act === "deploy_production");
      row(mode + " production starts a watch even when the first customer check fails",
        ["watching", true, 1, "Ana", "take_back_production", ["deploy_production"]],
        [r.state, !!r.live_fail, deployed.length, deployed[0]?.by, deployed[0]?.undo, w.acts]);
      w.now += interval;
      r = await line.step(r, w.deps);
      row(mode + " production can recover after two timed failures", ["deploy_production", "take_back"], w.acts);
      continue;
    }
    r.targets.push("api");
    r.done.push("deploy_staging:api:ccc");
    r = await line.step(r, w.deps);
    w.there = mode === "unknown" ? null : true;
    const reversed: string[] = [];
    w.deps.takeBack = async (e: string, t: string) => { reversed.push(e + ":" + t); return ok({ say: "done" }); };
    w.deps.journeys = async () => mode === "healthy" ? ok({ may: true, reasons: [] }) :
      mode === "unrelated" ? ok({ ...wrong(w.now).value, fails: [{ ...failure, target: "api", build: "bbb" }] }) : wrong(w.now);
    r = await line.step(r, w.deps);
    if (mode === "healthy") {
      row("healthy partial delivery proceeds to its approved sibling", ["live", ["deploy_production", "deploy_production"]], [r.state, w.acts]);
      continue;
    }
    if (mode === "partial") row("a partial failure is visible before the remaining approval", [true, true], [!!line.liveFails(r), !!r.live_fail]);
    w.now += interval;
    r = await line.step(r, w.deps);
    r = await line.step(r, w.deps);
    row(mode + " delivery never reverses an unpromoted sibling or advances through a failure",
      mode === "partial" ? [["production:web"], ["deploy_production", "revert"]] : [[], ["deploy_production"]], [reversed, w.acts]);
  }
  for (const outcome of ["failed", "held", "rolled back", "staging only"]) {
    const w = world();
    const r = await watched(w);
    w.there = true;
    r.state = "waiting_for_yes";
    r.targets.push("api");
    r.done.push("deploy_staging:api:ccc");
    w.acts.length = 0;
    const reversed: string[] = [];
    w.deps.takeBack = async (e: string, t: string) => { reversed.push(e + ":" + t); return ok({ say: "done" }); };
    let partial = r;
    if (outcome === "staging only") {
      w.deps.yes = () => ({ ...refused, unsupported: true });
      partial = await walk(w, partial, "watching", 3);
      row("staging-only service stays in the monitored set", true, partial.done.includes("no_production:api"));
      w.deps.journeys = async () => ok({ ...wrong(w.now).value, fails: [{ ...failure, target: "api", environment: "staging" }] });
    } else {
      w.deps.deploy = async () => ok({ end: outcome, say: "api needs attention" });
      partial = await line.step(r, w.deps);
      partial = await line.step(partial, w.deps);
      row(outcome + " sibling stops forward work and keeps the first installation under watch",
        ["watching", true, false], [partial.state, !!partial.waits?.includes("api"), partial.done.includes("deploy_production:api:ccc")]);
      w.deps.journeys = async () => wrong(w.now);
    }
    partial = await line.step(partial, w.deps);
    w.now += interval;
    partial = await line.step(partial, w.deps);
    partial = await line.step(partial, w.deps);
    row(outcome + " reverses the correct environments", outcome === "staging only" ?
      ["production:web", "staging:api"] : ["production:web"], reversed);
  }
  async function firstLook() {
    const w = world();
    const r = await watched(w);
    w.there = true;
    w.acts.length = w.told.length = 0;
    w.deps.journeys = async () => wrong(w.now);
    const first = await line.step(r, w.deps);
    return { w, first };
  }
  for (const interruption of ["unsure", "refused", "thrown", "missing placement"]) {
    const { w, first } = await firstLook();
    w.now += interval;
    if (interruption === "missing placement") w.there = null;
    else w.deps.journeys = async () => {
      if (interruption === "thrown") throw new Error("private-adapter-detail");
      return interruption === "unsure" ? unsure : refused;
    };
    const held = await line.step(first, w.deps);
    row(interruption + " clears the saved failure without taking back or disclosing adapter details",
      ["watching", false, false, [], false], [held.state, !!held.live_fail, !!w.saved.live_fail, w.acts,
        [held.waits, ...w.told].join(" ").includes("private-adapter-detail")]);
    w.there = true;
    w.now += interval;
    w.deps.journeys = async () => wrong(w.now);
    const next = await line.step(w.saved, w.deps);
    row("the first failure after " + interruption + " starts a new pair", [w.deps.now().toISOString(), []], [next.live_fail?.at, w.acts]);
  }
  for (const pair of ["fresh", "gap", "cached"]) {
    const { w, first } = await firstLook();
    const firstAt = w.deps.now().toISOString();
    const secondAt = w.now + interval;
    w.now = pair === "fresh" ? secondAt : secondAt + interval + 1;
    if (pair === "cached") w.deps.journeys = async () => wrong(secondAt);
    const next = await line.step(first, w.deps);
    const taken = next.done.includes("take_back:production:web:ccc");
    if (pair === "fresh") {
      row("two matching fresh failures ten minutes apart take back the observed build once",
        [firstAt, failure.scope, ["take_back"], true], [first.live_fail?.at, first.live_fail?.scope, w.acts, taken]);
    } else {
      row(pair === "gap" ? "a gap over twenty minutes starts a new pair" : "a second observation over ten minutes old cannot authorize a take-back",
        [[], false, pair === "gap" ? w.deps.now().toISOString() : null], [w.acts, taken, next.live_fail?.at ?? null]);
    }
  }
}
// two changes are live and a journey breaks: nothing says which one made it, or whether a build a person put there did
{
  const w = world();
  w.deps.journeys = async (at: string) => ok({ may: at === "live" ? w.live : w.may, reasons: ["On web, where build ccc is live, this fails: A visitor is greeted."] });
  let r = await watched(w), older = structuredClone(r);
  w.live = false;
  w.acts.length = 0;
  w.told.length = 0;
  r = await line.step(r, w.deps);
  r = await line.step(r, w.deps);
  w.newest = false;
  older = await line.step(older, w.deps);
  row("a journey that breaks on what is live takes nothing back", [[], "watching", "watching"], [w.acts, r.state, older.state]);
  row("it is said once, with the build, the journey and one press", [1, true, true], [w.told.length, w.told[0]?.includes("build ccc is live, this fails: A visitor is greeted"), w.told[0]?.includes(`loki deliver undo 1 ${line.liveFails(r)?.step} --by NAME`)]);
  row("the press it names takes production back", "take_back_production", line.undoOf(r, line.liveFails(r)?.step ?? 0));
  row("only the change that went live last asks", [true, null], [line.liveFails(r)?.at !== undefined, line.liveFails(older)]);
  w.live = true;
  r = await line.step(r, w.deps);
  row("and it goes away when the journey passes again", ["watching", null], [r.state, r.waits]);
}
// a process that died between the intent and the act of a take-back that had begun
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  r = await line.step(w.saved, w.deps);
  row("a take-back that was cut off and shows neither holds", ["watching", "take_back", ["take_back"], true], [r.state, r.intent?.act, w.acts, r.waits.includes("its end is not known: take back")]);
  w.there = true;
  r = await line.step(r, w.deps);
  row("a take-back that did not happen is done by the next pass", [["take_back", "take_back"], null], [w.acts, r.intent]);
  r = await walk(w, r, "taken_back");
  row("and the rest follows", ["take_back", "take_back", "revert", "take_kind_back", "pause"], w.acts);
}
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = false;
  r = await line.step(w.saved, w.deps);
  row("a take-back that did happen is recorded and not repeated", [["take_back"], true, true], [w.acts, r.done.includes("take_back:production:web:ccc"), r.steps.at(-1).ok]);
}
for (const open of [null, "https://example.test/pr/2"]) {
  const w = world();
  let r = await line.step(await begun(w), w.deps);
  w.acts.length = 0;
  w.die = "revert";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.unreadable = true;
  r = await line.step(w.saved, w.deps);
  const held = [r.intent?.act, w.acts.length];
  w.unreadable = false;
  w.open = open;
  r = await line.step(r, w.deps);
  row(open ? "a revert the host has is recorded and not repeated" : "a revert the host does not have is done by the next pass", [["revert", 1], open ? 1 : 2, true, true], [held, w.acts.length, r.done.includes("revert:ccc"), r.steps.at(-1).ok]);
}
{
  const w = world();
  let r = await watched(w);
  w.live = false;
  w.there = true;
  w.acts.length = 0;
  r.intent = { key: "take_back:production:web:ccc", act: "take_back", at: "2026-01-01T00:00:00Z" }; // by an older Loki, by itself
  r = await line.step(r, w.deps);
  row("a take-back an older Loki was about to start by itself is asked of a person", [[], "watching", true], [w.acts, r.state, line.liveFails(r) !== null]);
}
row("an answered change says only what Loki read: a review that only comments is not counted", "No check fails and no review asks for changes.", line.stateSay({ state: "answered", waits: null }));
{
  const w = world();
  w.deps.takeBack = async () => ok({ say: "This change is not in production of web any more, so nothing was moved.", moved: false });
  const r = await walk(w, await begun(w), "taken_back");
  const said: string[] = r.steps.map((x: any) => x.say);
  row("a take-back that moved nothing does not say it took the build back", [false, true], [said.some((x) => x.includes("took the build back")), said.includes("A journey fails on what is live. This change is not in production of web any more, so nothing was moved.")]);
}
{
  const w = world();
  let r = await armed(w);
  const real = w.deps.mergeAnswer;
  w.deps.mergeAnswer = async () => { throw new Error("no answer"); };
  r = await line.step(r, w.deps);
  w.deps.mergeAnswer = real;
  r = await walk(w, r, "armed");
  row("one merge answer that cannot be read disarms only until the next look reads a yes", ["armed", true], [r.state, w.look.armed]);
}
// Older intents cannot identify a deployment even when the exact build is visible.
{
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "waiting_for_yes");
  w.yes = "Ana";
  w.there = true;
  w.acts.length = 0;
  r.intent = { key: "deploy_production:web:ccc", act: "deploy_production", at: "2026-01-01T00:00:00Z" };
  r = await line.step(r, w.deps);
  row("a legacy deploy stays unresolved without an attempt ID", ["deploy_production", false, []],
    [r.intent?.act, r.done.includes("deploy_production:web:ccc"), w.acts]);
}
// delivery turned off after an act was cut off: the end is read and told, nothing is done
for (const mode of ["direct", "reused", "restart", "restart-off", "unknown"] as const) {
  const w = world(), commit = "a".repeat(40), deploy = "ship-20261222T100000Z-000001";
  let r = await armed(w);
  merge(w);
  w.look.merge_commit = commit;
  r = await walk(w, r, "waiting_for_yes");
  w.yes = "Ana";
  let attempt: string | undefined;
  const original = w.deps.deploy;
  w.deps.deploy = async (environment: string, _target?: string, _commit?: string, record?: typeof r) => {
    if (environment === "production") attempt = record?.intent?.attempt;
    const result = await original(environment);
    return mode === "reused" ? result : ok({ end: "accepted", say: "", deploy });
  };
  w.deps.installed = async (environment?: string, target?: string, head?: string, pin?: string) =>
    mode !== "unknown" && environment === "production" && target === "web" && head === commit && pin === attempt ?
      { by: "Ana", deploy } : null;
  const interrupted = mode !== "direct" && mode !== "reused";
  if (interrupted) {
    w.die = "deploy_production";
    try { await line.step(r, w.deps); } catch (e) { if ((e as Error).message !== "killed") throw e; }
    w.die = false;
    w.on = mode !== "restart-off";
    r = w.saved;
  }
  r = await line.step(r, w.deps);
  const pinned = mode !== "unknown" && mode !== "reused";
  const at = r.live_at;
  row(`${mode} production retains only an exact original attempt`, [
    mode !== "unknown", pinned ? [{ target: "web", attempt, deploy, commit }] : [], 1,
  ], [at !== null, r.production_attempts, w.acts.filter(a => a === "deploy_production").length]);
  w.now += 30_000;
  const after = await line.step(structuredClone(w.saved), w.deps);
  row(`${mode} production readback never replaces first live time or dispatches again`,
    [at, r.production_attempts, 1], [after.live_at, after.production_attempts, w.acts.filter(a => a === "deploy_production").length]);
}

for (const there of [true, null]) {
  const w = world();
  let r = await armed(w);
  merge(w);
  r = await walk(w, r, "waiting_for_yes");
  w.yes = "Ana";
  w.die = "deploy_production";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = there;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  const once = w.acts.filter((a) => a === "deploy_production").length;
  if (there) row("off after a production deploy that happened keeps its undo", ["stopped", null, "take_back_production", true, true, 1], [r.state, r.intent, line.undoOf(r, line.pressable(r) ?? 0), r.done.includes("deploy_production:web:ccc"), String(r.waits).includes("To take this change back: loki deliver undo 1 "), once]);
  else row("off after a production deploy that cannot be read says its end is not known", ["stopped", "deploy_production", `Delivery is off for this repository. ${line.endUnknown("deploy_production")}`, 1], [r.state, r.intent?.act, r.waits, once]);
}
for (const onFirst of [false, true]) {
  const w = world();
  w.look.checks = "red";
  let unmeasured = 0;
  const real = w.deps.spent;
  w.deps.spent = (usd: number | null) => {
    if (usd === null) unmeasured++;
    real(usd);
  };
  w.die = "answer";
  await line.step(fresh(), w.deps).catch(() => {});
  w.die = false;
  let r = w.saved;
  if (onFirst) r = await line.step(r, w.deps);
  w.on = false;
  r = await line.step(r, w.deps);
  r = await line.step(r, w.deps);
  row(`a lost answer then off writes one money line${onFirst ? ", also after a pass with delivery on" : ""}`, [1, "stopped"], [unmeasured, r.state]);
}
{
  const w = world();
  let r = await begun(w);
  w.cut = "take_back";
  r = await walk(w, r, "stopped");
  row("a refused take-back is never told as taken back and keeps its undo", ["stopped", false, true, ["take_back", "revert", "take_kind_back", "pause"], true], [r.state, line.deliveredFact(r).taken_back, line.pressable(r) !== null, w.acts, String(r.waits).startsWith(line.NOT_ALL_BACK)]);
}
for (const cut of ["take_back", null]) {
  const w = world();
  let r = await begun(w);
  w.cut = cut;
  for (let i = 0; i < 10 && !w.acts.includes("take_kind_back"); i++) r = await line.step(r, w.deps);
  w.die = "pause";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  row(cut ? "off after a cut pause keeps a refused take-back stopped" : "off after a cut pause ends a whole take-back as taken back", cut ? ["stopped", false] : ["taken_back", true], [r.state, line.deliveredFact(r).taken_back]);
}
{
  const w = world();
  let r = await begun(w);
  w.die = "take_back";
  await line.step(r, w.deps).catch(() => {});
  w.die = false;
  w.there = false;
  w.on = false;
  r = await line.step(w.saved, w.deps);
  row("off after a take-back that happened records it and says it did not finish", ["stopped", true, true, ["take_back"]], [r.state, r.done.includes("take_back:production:web:ccc"), String(r.waits).includes("did not finish"), w.acts]);
}
{
  // loki deploy status (integrations/delivery.ts, github.ts): a skipped run, a re-run, another repository's URL, another server's expired gh sign-in.
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { githubAdapter } = await import(join(ROOT, "loki-ts/src/integrations/github.ts"));
  const { observePr, changeIdForPr, readStream } = await import(join(ROOT, "loki-ts/src/integrations/delivery.ts"));
  const repo = join(process.argv[3]!, "deploy-status"), run = join(repo, ".loki/runs/e10-20260101T000000Z-aaaa"), oid = "c".repeat(40);
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "events.jsonl"), [{ type: "run.started", data: { change_id: "chg-1" } }, { type: "pr.opened", data: { url: "https://github.com/acme/web/pull/7" } }].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const ran = (id: number, status: string, conclusion: string) => ({ databaseId: id, status, conclusion, headSha: oid });
  let runs = [ran(991, "completed", "success")];
  const gh = async (args: string[]) => ({ code: 0, stderr: "", stdout: JSON.stringify(args[0] === "pr" ? { state: "MERGED", mergeCommit: { oid } } : runs) });
  const read = () => observePr(repo, "acme/web", 7, "chg-1", { provider: "github_actions", workflow: "deploy.yml", environment: "production" }, gh);
  const statuses = () => readStream(repo).map((e: any) => e.data.status);
  await read();
  runs = [ran(993, "completed", "skipped"), ...runs];
  await read();
  row("a skipped workflow run is not recorded as a failed deploy", ["succeeded"], statuses());
  runs = [ran(991, "in_progress", "")];
  await read();
  runs = [ran(991, "completed", "success")];
  await read();
  row("a re-run that succeeds again is recorded again", ["succeeded", "started", "succeeded"], statuses());
  row("a URL of another repository is not answered with this one's Change", ["chg-1", null], [changeIdForPr(repo, 7, "acme/web"), changeIdForPr(repo, 7, "other/repo")]);
  const host = githubAdapter({ gh: async (args: string[]) => ({ code: args.join(" ") === "auth status --hostname github.com" ? 0 : 1, stdout: "", stderr: "" }) });
  row("another server's expired gh sign-in does not refuse github.com", true, (await host.can("https://github.com/o/r.git", {})).armMerge);
}

{ // taking a merge back through the real adapter and a stand-in gh: what a person is told depends on what the host then shows
  const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { disarmByPerson, disarmAllByPerson, needReviewer, personArms } = await import(join(ROOT, "loki-ts/src/ship/deliver_local.ts"));
  const { shipRecordDir } = await import(join(ROOT, "loki-ts/src/ship/ledger.ts"));
  const { deliverLine } = await import(join(ROOT, "loki-ts/src/ship/merge_policy.ts"));
  const base = join(process.argv[3]!, "taken-back"), bin = join(base, "bin"), head = "a".repeat(40), path = process.env["PATH"];
  mkdirSync(bin, { recursive: true });
  // state: OPEN, MERGED, CLOSED or gone (pr view fails). armed: whether an open pull request still shows auto-merge.
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
state="$(cat "${base}/state")"; armed=null; [ -f "${base}/armed" ] && armed='{}'
case "$1 $2" in
  "api graphql") printf '{"data":{"repository":{"pullRequest":{"isInMergeQueue":%s}}}}' "$(cat "${base}/queue")" ;;
  "pr view") [ "$state" != gone ] || exit 1; printf '{"state":"%s","headRefOid":"${head}","baseRefName":"main","autoMergeRequest":%s}' "$state" "$armed" ;;
  *) exit 0 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  process.env["PATH"] = `${bin}:${path}`;
  const host = (state: string, armed = false, queue = false): void => {
    writeFileSync(join(base, "state"), state); writeFileSync(join(base, "queue"), String(queue));
    execFileSync("rm", ["-f", join(base, "armed")]);
    if (armed) writeFileSync(join(base, "armed"), "");
  };
  const checkout = (name: string): string => {
    const dir = join(base, name);
    mkdirSync(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["remote", "add", "origin", `https://github.com/o/${name}.git`], { cwd: dir });
    return dir;
  };
  try {
    const pressed = checkout("pressed");
    deliverLine(pressed, "Lee", { act: "arm", change: "1", head, about: "by_person" });
    host("MERGED", false, true); // queued at the first read, merged by the time the pull request was read
    const queued = await disarmByPerson(pressed, "1", "Lee");
    row("a press that finds the change merged says there is nothing to take back and drops the press", [false, true, "Change 1 is merged already, so there is nothing to take back.", []],
      [queued.ok, queued.over ?? false, queued.say, [...personArms(shipRecordDir(pressed)).keys()]]);
    deliverLine(pressed, "Lee", { act: "arm", change: "2", head, about: "by_person" });
    host("CLOSED");
    const all = await disarmAllByPerson(pressed, "Lee");
    row("turning delivery off reports nothing for a change that is closed already", [[], []], [all, [...personArms(shipRecordDir(pressed)).keys()]]);
    deliverLine(pressed, "Lee", { act: "arm", change: "3", head, about: "by_person" });
    host("OPEN", true);
    const still = await disarmByPerson(pressed, "3", "Lee");
    row("a change the host still shows armed stays pressed", [false, false, ["3"]], [still.ok, still.over ?? false, [...personArms(shipRecordDir(pressed)).keys()]]);

    // a category a person now has to review: what is said of an armed change that could not be disarmed
    const asked = async (name: string, state: string, armed = false): Promise<[string, any]> => {
      const dir = checkout(name), record = shipRecordDir(dir), { repoId } = await import(join(ROOT, "loki-ts/src/util/repo_record.ts"));
      const r: any = fresh();
      Object.assign(r, { repo: repoId(dir).key, state: "armed", category: "docs", head, armed_head: head, pr_url: `https://github.com/o/${name}/pull/1` });
      line.writeRecord(record, r);
      host(state, armed);
      const said = await needReviewer(dir, "docs", "Lee");
      return [said.join(" "), line.readRecords(record)[0]];
    };
    for (const [name, state, words] of [["merged-first", "MERGED", "is merged already"], ["closed-first", "CLOSED", "is closed already"]] as const) {
      const [said, saved] = await asked(name, state);
      row(`a change the host ${state.toLowerCase()} first is not said to be able to merge still`, [true, false, "armed"], [said.includes(words), said.includes("may still merge"), saved.state]);
      if (state !== "MERGED") continue;
      const w = world();
      w.look.state = "merged"; w.look.merge_commit = "f".repeat(40);
      row("the next pass records that merge", "f".repeat(40), (await line.step(saved, w.deps)).merge_commit);
    }
    for (const [name, state] of [["open-still", "OPEN"], ["unread", "gone"]] as const) {
      const [said] = await asked(name, state, true);
      row(`a disarm that fails on a change that is ${name === "unread" ? "not readable" : "open"} still says it may merge`, [true, false], [said.includes("may still merge by itself"), said.includes("already")]);
    }
  } finally { process.env["PATH"] = path; }
}
