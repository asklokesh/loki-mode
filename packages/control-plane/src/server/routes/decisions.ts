// Hub decisions on a finished run (the "decide fair / not fair" and "mark ready" buttons of the Loki Hub concept).
// New file: no route owns a person's decision on a run's holding items; control.ts owns stop, retry and resume and stays as it is.
//
//   GET  /v1/runs/:source/:run/decisions   the holding items of the run's current receipt, each with its latest decision, and all_fair
//   POST /v1/runs/:source/:run/decisions   { item, decision: "fair" | "not_fair", note? }: one decision on one holding item
//   POST /v1/runs/:source/:run/ready       {}: every holding item decided fair, the policy allows it, a draft pull request exists: mark it ready
//                                          for review through the engine's push script (pr-ready), comment who accepted which items, set the
//                                          loki/receipt status to pending "items accepted by <who>, ready to merge on your review"
//
// What this never does: change the signed receipt, its verdict, or any gate that reads them; set loki/receipt to success (receiptStatusOf in
// engine10/stages/pr.ts defines no human-accepted state, so the status stays pending); start a run (not_fair returns the retry route's request,
// it does not send it). The run and its holding items come from this server's own records (runDetail, the stored events), never from the caller.
// Decisions are keyed by the receipt sha they applied to: a later receipt.sealed on the run makes every older decision stale.
// ready acts only on the commit the receipt sealed: the pull request head must be the receipt's head_sha, or this run's own Wall child of it (the
// commit seal publishes after it computes head_sha, checked by the engine's own wallChild rule against the receipt's wall.files). A later push by
// anyone else emits no receipt.sealed, so without this check the decisions would stay current and be applied to code the receipt never covered.
// Storage: tables run_decisions and run_ready (migration 0015, declared in schema.ts too), read and written through the raw SQLite handle.
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context } from "hono";
import { DISPLAY_READY, displayLabel } from "../../../../../loki-ts/src/engine10/hold_labels.ts";
import { DEFAULT_PUSH_SH, runPrReady, runReceiptStatus } from "../../../../../loki-ts/src/engine10/stages/pr.ts";
import { computeReceiptHash } from "../../../../../loki-ts/src/engine10/verify_cmd.ts";
import { wallChild } from "../../../../../loki-ts/src/util/check_result.ts";
import { githubRepoFromUrl, readOriginUrl } from "../../../../../loki-ts/src/util/engine_origin.ts";
import { policyGate, type PolicyGate } from "../../../../../loki-ts/src/util/run_outputs.ts";
import { stopOrderOf } from "../../../../../loki-ts/src/util/run_control.ts";
import { actorLabel, currentActor } from "../actor.ts";
import { audit } from "../audit.ts";
import type { Db } from "../../db/migrate.ts";
import { isLoopbackHost, runInOrg } from "../auth.ts";
import { defaultGh, notLocalSentence, runFolderOf, type GhRunner } from "../repos.ts";
import { noNewStart } from "../result_lines.ts";
import { holdingItems, loadEvents, runDetail, type HoldingItem, displayFacts } from "../runs.ts";
import { PUBLISH_ARGV, runCollect } from "../spawn.ts";
import type { RouteCtx } from "./index.ts";
import { sameOrigin } from "./session_control.ts";

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[0-9a-f]{64}$/, SHA1 = /^[0-9a-f]{40}$/;
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100})\/pull\/([1-9][0-9]{0,9})$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/;
export const MAX_BODY = 8_000, MAX_ITEM = 300, MAX_NOTE = 1_000, MAX_RECEIPT_BYTES = 20_000_000;
export const DECISIONS = ["fair", "not_fair"] as const;
export type Decision = (typeof DECISIONS)[number];
/** What a person may do from the Hub, by their role in the organisation: the one table every act asks, on the server, each time. The owner of this Hub always may; a viewer may none;
 *  a member answers and decides items; an operator also stops, puts back and sees; an admin also publishes (marks a run ready, opens its pull request) and decides a deploy.
 *  What is not in the row of a role is refused whatever its token's scopes say, so demoting a person narrows them at once. */
export const ACTS = ["answer", "approve", "stop", "retry", "see", "publish", "deploy"] as const;
export type Act = (typeof ACTS)[number];
const ALLOWED: Readonly<Record<string, readonly Act[]>> = {
  owner: ACTS, admin: ACTS,
  operator: ["answer", "approve", "stop", "retry", "see"],
  member: ["answer", "approve", "see"],
  viewer: [],
};
/** An act that only a person's yes can give: a token that no person holds never counts as one, whatever its role. */
const PERSON_ONLY: readonly Act[] = ["approve", "publish", "deploy"];
export type ActRight = { ok: true; person: string; role: string } | { ok: false; why: string; code: "role_cannot" | "person_only"; role: string };
/** Whether this actor may do this act. The owner on the Hub's own machine keeps all of them. An agent or a service token is never a person. */
export function mayAct(actor: ReturnType<typeof currentActor>, act: Act): ActRight {
  if (!actor || actor.kind === "owner") return { ok: true, person: actor?.label ?? "owner", role: "owner" };
  if (PERSON_ONLY.includes(act) && (actor.kind === "service" || actor.userId === null)) return { ok: false, code: "person_only", role: actor.role, why: "A person gives this yes. A token that no person holds cannot give it." };
  if (!(ALLOWED[actor.role] ?? []).includes(act)) return { ok: false, code: "role_cannot", role: actor.role, why: `A ${actor.role} may not ${ACT_WORDS[act]} here. Ask an admin of the organisation.` };
  return { ok: true, person: actor.label, role: actor.role };
}
const ACT_WORDS: Readonly<Record<Act, string>> = { answer: "answer a question", approve: "decide an item", stop: "stop work", retry: "put work back or start it again", see: "mark work as seen", publish: "publish a change", deploy: "decide a deploy" };
/** The act, checked on the server each time it is asked for. A refusal is written to the audit log with the person and the role, so the log shows who tried what; a yes is written by the
 *  route that does the act, which names the same person. Null when it may go on, else the answer to send. */
export function actRefusal(db: Db, act: Act, target: string): { status: 403; body: { error: string; code: string } } | null {
  const r = mayAct(currentActor(), act);
  if (r.ok) return null;
  audit(db, { kind: `act.${act}`, target, result: "refused", detail: `${actorLabel()} as ${r.role}: ${r.code}` });
  return { status: 403, body: { error: r.why, code: r.code } };
}
/** The loki/receipt description once a person accepted every item (receiptStatusOf has no human-accepted state, so the state stays pending). */
export const acceptedDescription = (who: string): string => `items accepted by ${who}, ready to merge on your review`;

/** Test and wiring seams. Absent: the real push script, gh, policy gate and origin reader. */
export interface DecisionDeps {
  pushScript?: string;
  gh?: GhRunner;
  policy?: (repoDir: string, runId: string) => PolicyGate;
  originOf?: (repoDir: string) => string | null;
  /** The loki binary the publish route runs (default ctx.startBin, else "loki" on PATH). */
  bin?: string;
  now?: () => Date;
  /** The publish route's runner: argv in the run's checkout, exit code and output back. Absent: runCollect (spawn.ts), which runs the real binary. */
  publish?: (argv: string[], cwd: string) => Promise<{ exit: number | null; stdout: string; stderr: string }>;
}
/** The labels whose run the publish route will publish: a sealed result Loki stands behind. FAILED, TAMPERED and the rest are never published. */
export const PUBLISHABLE: readonly string[] = ["VERIFIED", DISPLAY_READY, "NOT_PROVEN"];
/** A pull request link in what the publish command printed: the last github.com pull request URL on its own, else null. */
export function prUrlIn(text: string): string | null {
  const all = [...text.matchAll(/https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9][0-9]{0,9}(?![0-9A-Za-z/])/g)].map((m) => m[0]);
  const last = all.length ? all[all.length - 1]! : null;
  return last && PR_URL.test(last) ? last : null;
}
/** The last few non-empty lines of a command's output, cleaned: git's and the command's own words for why it failed. */
export const tailWords = (text: string, lines = 4): string => clean(text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-lines).join(" / "), 600);

/** Caller text cleaned: control characters (newlines too) become one space, trimmed, capped. */
export const clean = (s: string, max: number): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
export type { HoldingItem };
type RunView = { source: string; run: string; label: string | null; receipt: string | null; ended: boolean; prUrl: string | null; prDraft: boolean | null; originRepo: string | null; items: HoldingItem[] };

/** The run as this server records it: its display label, its CURRENT receipt sha (the last receipt.sealed), its pull request, and the items that
 *  hold its label: every not_proven_plain line whose holds is "yes" (as GET /v1/runs/:source/:run computes it), joined with the display label's own
 *  items (what "N items to check" counts), so an item either reader names must be decided. Null when the run is unknown. */
export function runView(db: RouteCtx["db"], source: string, run: string): RunView | null {
  const d = runDetail(db, source, run);
  if (!d) return null;
  const evs = loadEvents(db, source, run);
  const lastSeal = evs.findLast((e) => e.type === "receipt.sealed")?.data as Record<string, unknown> | undefined;
  const receipt = typeof lastSeal?.["receipt_sha256"] === "string" && SHA256.test(lastSeal["receipt_sha256"] as string) ? (lastSeal["receipt_sha256"] as string) : null;
  let dl: ReturnType<typeof displayLabel> | null = null;
  try { dl = displayLabel(displayFacts(evs)); } catch { dl = null; }
  const items = holdingItems(d.not_proven_plain, dl?.items ?? []);
  return { source, run, label: d.display_label ?? null, receipt, ended: !!d.ended_at, prUrl: d.pr_url ?? null, prDraft: d.pr_draft ?? null, originRepo: d.origin_repo ?? null, items };
}

/** The holding item a caller names: its id, else its file, else its kind, else its raw line. Ambiguous (two items share the file or kind) is an error. */
export function resolveItem(items: readonly HoldingItem[], want: string): { item: HoldingItem } | { error: "item_not_holding" | "item_ambiguous"; candidates?: string[] } {
  for (const pick of [(i: HoldingItem) => i.id === want, (i: HoldingItem) => i.file === want, (i: HoldingItem) => i.kind === want, (i: HoldingItem) => i.raw === want]) {
    const hit = items.filter(pick);
    if (hit.length === 1) return { item: hit[0]! };
    if (hit.length > 1) return { error: "item_ambiguous", candidates: hit.map((i) => i.id) };
  }
  return { error: "item_not_holding" };
}

type DecisionRow = { id: number; source_id: string; run_id: string; receipt_sha256: string; item_id: string; item_kind: string; item_file: string | null; item_raw: string; decision: string; note: string | null; actor: string; created_at: string };
type ReadyRow = { source_id: string; run_id: string; receipt_sha256: string; pr_url: string; head_sha: string; actor: string; items: string; comment_posted: number; status_set: number; created_at: string };

/** Every decision on a run, newest first, each marked stale when it applied to another receipt than the current one. */
function decisionsOf(sql: Database, source: string, run: string, receipt: string | null) {
  const rows = sql.query("select * from run_decisions where source_id = ? and run_id = ? order by id desc limit 500").all(source, run) as DecisionRow[];
  return rows.map((r) => ({ id: r.id, item_id: r.item_id, item_kind: r.item_kind, item_file: r.item_file, decision: r.decision, note: r.note, by: r.actor, at: r.created_at, receipt_sha256: r.receipt_sha256, stale: r.receipt_sha256 !== receipt }));
}
/** The latest decision per holding item on the current receipt, and whether every holding item is decided fair. No items never reads as all fair. */
export function itemState(sql: Database, v: RunView) {
  const latest = new Map<string, DecisionRow>();
  if (v.receipt) for (const r of sql.query("select * from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? order by id asc").all(v.source, v.run, v.receipt) as DecisionRow[]) latest.set(r.item_id, r);
  const items = v.items.map((i) => { const r = latest.get(i.id); return { ...i, decision: (r?.decision ?? null) as Decision | null, decided_by: r?.actor ?? null, decided_at: r?.created_at ?? null, note: r?.note ?? null }; });
  return { items, all_fair: v.receipt !== null && items.length > 0 && items.every((i) => i.decision === "fair") };
}

/** The request the retry route (control.ts, POST /v1/runs/:source/:run/retry) accepts: a loopback JSON POST whose body carries the note. The retry
 *  starts a fresh `loki start` of the same issue ref or task text and, once the new run has begun, delivers the note to it as a Hub direction
 *  (routes/steer.ts deliverDirection: read before its next plan or implement session). Whether it arrived is the start request's note.status. */
export function retryPayload(source: string, run: string, item: HoldingItem, note: string | null) {
  const what = item.file ? `${item.kind}: ${item.file}` : item.kind;
  const ask = `Restore the original test (${what}) and rerun.${note ? ` ${note}` : ""}`.slice(0, MAX_NOTE + 200);
  return { method: "POST", path: `/v1/runs/${encodeURIComponent(source)}/${encodeURIComponent(run)}/retry`, headers: { "content-type": "application/json" }, body: { note: ask }, note: ask, note_carried: true };
}

/** Text from the receipt or an actor label in a GitHub comment: cleaned, and put in a code span when it holds @ or # (or a backtick), so a name in it
 *  never notifies anyone and a #N never links an issue. */
export const quiet = (s: string, max: number): string => { const t = clean(s, max); return /[@#`]/.test(t) ? `\`${t.replace(/`/g, "'")}\`` : t; };

/** The comment the ready route posts on the pull request: who accepted which items, for which receipt. Item text is the receipt's own, cleaned. */
export function acceptedComment(who: string, receipt: string, items: readonly { kind: string; file: string | null; plain: string }[], at: string): string {
  const line = (i: { kind: string; file: string | null; plain: string }) => `- ${quiet(i.plain, 200)}${i.file ? ` (${quiet(i.file, 160)})` : ""}: decided fair`;
  who = quiet(who, 200);
  return [`Loki Hub: ${who} checked ${items.length === 1 ? "the item" : `the ${items.length} items`} that held this pull request and accepted ${items.length === 1 ? "it" : "them"} on ${at.slice(0, 10)}, for receipt sha256:${receipt.slice(0, 12)}.`, "", ...items.map(line), "",
    "The signed receipt is unchanged (its verdict stays NOT PROVEN). The loki/receipt status stays pending: it is ready to merge on your review."].join("\n");
}

export type SealedHead = { head: string; wallFiles: { path: string; sha256: string }[] };
/** The commit the run's receipt sealed, read from this server's own copy of the run (<repo>/.loki/runs/<run>/receipt.json, contained as the verify
 *  route contains it), never from the caller or GitHub. The receipt must hash to its own receipt_sha256, that sha must be the run's current receipt
 *  (the last receipt.sealed this server recorded), and it must name this run. Anything else is an error: ready fails closed. */
export function sealedHeadOf(repoDir: string, run: string, receiptSha: string): SealedHead | { error: string } {
  let file: string;
  try {
    const root = realpathSync(join(repoDir, ".loki", "runs")), runDir = realpathSync(join(root, run));
    if (runDir !== join(root, run)) return { error: "the run directory is not where this server expects it" };
    file = realpathSync(join(runDir, "receipt.json"));
    if (!file.startsWith(runDir + sep)) return { error: "the receipt is outside the run directory" };
  } catch { return { error: "the run's receipt.json is not on this machine" }; }
  let text: string;
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      if (size > MAX_RECEIPT_BYTES) return { error: "the run's receipt.json is too large" };
      const buf = Buffer.alloc(size); let got = 0;
      while (got < size) { const n = readSync(fd, buf, got, size - got, got); if (n <= 0) break; got += n; }
      text = buf.subarray(0, got).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return { error: "the run's receipt.json cannot be read" }; }
  let r: Record<string, unknown>;
  try { const p = JSON.parse(text) as unknown; if (!p || typeof p !== "object" || Array.isArray(p)) return { error: "the run's receipt.json is not a receipt" }; r = p as Record<string, unknown>; } catch { return { error: "the run's receipt.json is not valid JSON" }; }
  let computed: string;
  try { computed = computeReceiptHash(r); } catch { return { error: "the run's receipt.json cannot be hashed" }; }
  if (r["receipt_sha256"] !== computed) return { error: "the run's receipt.json does not hash to its receipt_sha256" };
  if (computed !== receiptSha) return { error: "the run's receipt.json is not the receipt this server recorded as current" };
  if (r["run_id"] !== run) return { error: "the run's receipt.json names another run" };
  const head = r["head_sha"];
  if (typeof head !== "string" || !SHA1.test(head)) return { error: "the receipt names no commit" };
  const w = (r["wall"] as { files?: unknown } | undefined)?.files;
  const wallFiles = Array.isArray(w) ? (w as unknown[]).filter((f): f is { path: string; sha256: string } => !!f && typeof (f as { path?: unknown }).path === "string" && typeof (f as { sha256?: unknown }).sha256 === "string").map((f) => ({ path: f.path, sha256: f.sha256 })) : [];
  return { head, wallFiles };
}

/** Read-only git in the run's checkout: argv only, no hooks or pager, GIT_* from the server's environment dropped. */
function readGit(repoDir: string, args: readonly string[]): { out: string; code: number } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") && k !== "LOKI_CONTROL_TOKEN") env[k] = v;
  env.GIT_TERMINAL_PROMPT = "0"; env.GIT_OPTIONAL_LOCKS = "0";
  try {
    const r = spawnSync("git", ["-C", repoDir, "-c", "core.hooksPath=/dev/null", "--no-pager", ...args], { env, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    return { out: r.stdout ?? "", code: r.status ?? 1 };
  } catch { return { out: "", code: 1 }; }
}

/** Whether a pull request head is the commit the receipt sealed: the sealed head itself, or this run's Wall child of it (present in this checkout,
 *  one parent which is the sealed head, the Loki-Wall-Publish trailer of this run, and only the receipt's Wall files with their sealed bytes, which is
 *  the engine's own wallChild rule run against that commit). Anything else, a commit this checkout does not have included, is not covered. */
export async function headCovered(repoDir: string, run: string, sealed: SealedHead, prHead: string): Promise<boolean> {
  if (!SHA1.test(prHead)) return false;
  if (prHead === sealed.head) return true;
  if (sealed.wallFiles.length === 0) return false;
  if (readGit(repoDir, ["cat-file", "-e", `${prHead}^{commit}`]).code !== 0) return false;
  const parents = readGit(repoDir, ["rev-list", "--parents", "-n", "1", prHead]);
  if (parents.code !== 0 || parents.out.trim() !== `${prHead} ${sealed.head}`) return false;
  const at = (a: string): string => (a === "HEAD" ? prHead : a === "HEAD^" ? `${prHead}^` : a.startsWith("HEAD:") ? `${prHead}:${a.slice(5)}` : a);
  return wallChild(async (args) => readGit(repoDir, args.map(at)), run, repoDir, sealed.wallFiles);
}

export function registerDecisions(ctx: RouteCtx, deps: DecisionDeps = {}): void {
  const { app, act, db } = ctx;
  const sql: Database = ctx.sqlite ?? (db as unknown as { $client: Database }).$client;
  const now = deps.now ?? (() => new Date());
  const busy = new Set<string>();

  /** A scoped token: the run must be in its organisation (the same 404 an unknown run gets) and the token must hold `need`. Null when allowed. */
  const scopedRefusal = (c: Context, source: string, run: string, need: "runs:read" | "runs:write"): Response | null => {
    const a = currentActor();
    if (!a || a.kind === "owner") return null;
    if (!runInOrg(db, source, run, a, need === "runs:write")) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    if (!a.scopes.includes(need)) return c.json({ error: `this token lacks the ${need} scope`, code: "scope_missing" }, 403);
    return null;
  };
  const ids = (c: Context): { source: string; run: string } | null => {
    const source = c.req.param("source") ?? "", run = c.req.param("run") ?? "";
    return ID.test(source) && ID.test(run) && !source.includes("..") && !run.includes("..") ? { source, run } : null;
  };
  /** A write: JSON only, a browser Origin must be this host, and with no token set only a loopback peer and Host may write (fail closed). */
  const writeRefusal = (c: Context): Response | null => {
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json", code: "bad_content_type" }, 400);
    if (!sameOrigin(c)) return c.json({ error: "origin not allowed", code: "origin_not_allowed" }, 403);
    if (!ctx.token && !(ctx.peerIsLoopback(c) && isLoopbackHost(c.req.header("host")))) return c.json({ error: "without a Control Plane token only loopback requests may write", code: "loopback_only" }, 403);
    return null;
  };
  const readBody = async (c: Context): Promise<Record<string, unknown> | Response> => {
    const text = await c.req.text();
    if (text.length > MAX_BODY) return c.json({ error: "body too large", code: "body_too_large" }, 413);
    try { const b = JSON.parse(text || "{}") as unknown; return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : c.json({ error: "body must be a JSON object", code: "invalid_body" }, 400); } catch { return c.json({ error: "invalid JSON", code: "invalid_json" }, 400); }
  };

  app.get("/v1/runs/:source/:run/decisions", (c) => {
    const k = ids(c);
    if (!k) return c.json({ error: "invalid run id", code: "invalid_run_id" }, 400);
    const refused = scopedRefusal(c, k.source, k.run, "runs:read"); if (refused) return refused;
    const v = runView(db, k.source, k.run);
    if (!v) return c.json({ error: "run not found", code: "run_not_found" }, 404);
    const st = itemState(sql, v), ready = sql.query("select * from run_ready where source_id = ? and run_id = ? and receipt_sha256 = ?").get(k.source, k.run, v.receipt ?? "") as ReadyRow | null;
    const noSendBack = noNewStart(db, k.source, k.run);
    return c.json({
      ...(noSendBack ? { no_send_back: `${noSendBack}.` } : {}),
      source_id: v.source, run_id: v.run, display_label: v.label, decidable: v.ended && v.label === DISPLAY_READY && v.receipt !== null, receipt_sha256: v.receipt,
      pr_url: v.prUrl, items: st.items, all_fair: st.all_fair, decisions: decisionsOf(sql, k.source, k.run, v.receipt),
      ready: ready ? { by: ready.actor, at: ready.created_at, pr_url: ready.pr_url, head_sha: ready.head_sha, comment_posted: ready.comment_posted === 1, status_set: ready.status_set === 1 } : null,
    });
  });

  app.post("/v1/runs/:source/:run/decisions", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    const done = (status: 200 | 400 | 403 | 404 | 409 | 413 | 422, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.decision", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    const w = writeRefusal(c); if (w) { audit(db, { kind: "run.decision", target, result: "refused", detail: "write guard" }); return w; }
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.decision", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const no = actRefusal(db, "approve", target); if (no) return c.json(no.body, no.status);
    const b = await readBody(c); if (b instanceof Response) return b;
    const decision = b.decision, rawItem = b.item, rawNote = b.note;
    if (typeof decision !== "string" || !(DECISIONS as readonly string[]).includes(decision)) return done(400, "refused", { error: `decision must be one of ${DECISIONS.join(", ")}`, code: "invalid_decision" });
    if (typeof rawItem !== "string" || clean(rawItem, MAX_ITEM + 1).length === 0 || rawItem.length > MAX_ITEM * 4) return done(400, "refused", { error: `item must be a non-empty string of at most ${MAX_ITEM} characters`, code: "invalid_item" });
    if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") return done(400, "refused", { error: "note must be a string", code: "invalid_note" });
    const want = clean(rawItem, MAX_ITEM), note = typeof rawNote === "string" && clean(rawNote, MAX_NOTE) ? clean(rawNote, MAX_NOTE) : null;
    const v = runView(db, k.source, k.run);
    if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
    if (!v.ended) return done(409, "refused", { error: "the run has not finished", code: "run_not_finished" });
    if (v.label !== DISPLAY_READY) return done(409, "refused", { error: `only a run labelled ${DISPLAY_READY} takes decisions; this one reads ${v.label?.replace(/_/g, " ") ?? "no label"}`, code: "not_ready_for_review", display_label: v.label });
    if (!v.receipt) return done(409, "refused", { error: "the run has no sealed receipt", code: "no_receipt" });
    const r = resolveItem(v.items, want);
    if ("error" in r) return done(r.error === "item_ambiguous" ? 409 : 422, "refused", { error: r.error === "item_ambiguous" ? "more than one holding item matches; send its id" : "no item that holds this run's label matches", code: r.error, ...(r.candidates ? { candidates: r.candidates } : {}), items: v.items.map((i) => ({ id: i.id, kind: i.kind, file: i.file })) });
    const caller = currentActor(), named = !caller || caller.kind === "owner" ? stopOrderOf(b) : null; // #956: the entry from chat holds the owner's token and names the person who said yes
    const who = named ? `${named.by} (${named.from})` : actorLabel(), at = now().toISOString(), it = r.item;
    // Idempotent: the same person sending the same decision and note on the same receipt again changes nothing and is answered as before.
    const last = sql.query("select * from run_decisions where source_id = ? and run_id = ? and receipt_sha256 = ? and item_id = ? order by id desc limit 1").get(k.source, k.run, v.receipt, it.id) as DecisionRow | null;
    let row: DecisionRow, existing = false;
    if (last && last.decision === decision && last.actor === who && (last.note ?? null) === note) { row = last; existing = true; }
    else {
      row = sql.query("insert into run_decisions (source_id, run_id, receipt_sha256, item_id, item_kind, item_file, item_raw, decision, note, actor, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) returning *")
        .get(k.source, k.run, v.receipt, it.id, it.kind.slice(0, 200), it.file, it.raw.slice(0, 4000), decision, note, who, at) as DecisionRow;
    }
    const st = itemState(sql, v);
    const body: Record<string, unknown> = { ok: true, existing, decision: { id: row.id, item_id: row.item_id, item_kind: row.item_kind, item_file: row.item_file, decision: row.decision, note: row.note, by: row.actor, at: row.created_at, receipt_sha256: row.receipt_sha256 }, all_fair: st.all_fair };
    const noSendBack = decision === "not_fair" ? noNewStart(db, k.source, k.run) : null;
    if (decision === "not_fair") Object.assign(body, noSendBack ? { no_send_back: `${noSendBack}.` } : { retry: retryPayload(k.source, k.run, it, note) });
    return done(200, existing ? "unchanged" : "ok", body, `${decision} item ${it.id} (${it.kind.slice(0, 80)}) receipt ${v.receipt.slice(0, 12)}`);
  });

  // publish: a finished, sealed run whose pull request was not opened is published by the installed loki (PUBLISH_ARGV in spawn.ts, the one
  // place its argv is spelled) in the run's own checkout. Same guards as ready: loopback only, same origin, a scoped token needs runs:write and an
  // approver role, audited. Success is a pull request link for the run's own repository parsed from what the command printed, nothing less.
  act.post("/v1/runs/:source/:run/publish", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    type S = 200 | 400 | 403 | 404 | 409 | 413 | 502;
    const done = (status: S, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.publish", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.publish", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const actor = currentActor();
    const may = mayAct(actor, "publish"); if (!may.ok) return done(403, "refused", { error: may.why, code: may.code === "person_only" ? "person_only" : "role_cannot_approve" });
    const b = await readBody(c); if (b instanceof Response) return b;
    const v = runView(db, k.source, k.run);
    if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
    if (!v.ended) return done(409, "refused", { error: "the run has not finished", code: "run_not_finished" });
    if (!v.receipt) return done(409, "refused", { error: "the run has no sealed receipt, so there is nothing to publish", code: "no_receipt" });
    if (v.prUrl) return done(409, "refused", { error: "this run already has a pull request", code: "pr_exists", pr_url: v.prUrl });
    // A pull request an earlier publish opened (published-pr.json; the signed log is never appended, so v.prUrl stays null) is answered as success.
    const already = runDetail(db, k.source, k.run)?.delivery.published?.url ?? null;
    if (already) return done(200, "unchanged", { ok: true, existing: true, pr_url: already, command: PUBLISH_ARGV("loki", k.run).slice(1).join(" ") }, `already published ${already}`);
    if (!PUBLISHABLE.includes(String(v.label ?? ""))) return done(409, "refused", { error: `only a run labelled VERIFIED, ${DISPLAY_READY} or NOT PROVEN is published; this one reads ${v.label?.replace(/_/g, " ") ?? "no label"}`, code: "not_publishable", display_label: v.label });
    const repo = runFolderOf(db, k.source, k.run) ?? ""; // local_repos, else the record index (a run in a Loki-managed worktree)
    if (!repo) return done(404, "refused", { error: notLocalSentence("publish"), code: "repo_not_local" });
    const key = `publish:${k.source}/${k.run}`;
    if (busy.has(key)) return done(409, "refused", { error: "this run is already being published", code: "busy" });
    busy.add(key);
    try {
      const argv = PUBLISH_ARGV(deps.bin ?? ctx.startBin ?? "loki", k.run), shown = argv.slice(1).join(" ");
      const r = await (deps.publish ?? ((a, cwd) => runCollect(a, cwd)))(argv, repo);
      if (r.exit !== 0) return done(502, "error", { error: `loki ${shown} did not open the pull request${r.exit === null ? "" : ` (exit ${r.exit})`}: ${tailWords(`${r.stdout}\n${r.stderr}`) || "it printed nothing"}`, code: "publish_failed", exit: r.exit }, `exit ${r.exit}`);
      // loki start --resume prints "published run <id>: PR <url>" (or "PR reused <url>") on a new pull request and "publish: run <id> already opened its
      // pull request: <url>" when one exists; both exit 0 and both are success. Read both streams: the line goes to stdout today.
      const url = prUrlIn(`${r.stdout}\n${r.stderr}`);
      const repoOf = url ? PR_URL.exec(url)![1]!.toLowerCase() : null;
      if (!url || (v.originRepo && repoOf !== v.originRepo.toLowerCase())) return done(502, "error", { error: `loki ${shown} finished but printed no pull request link for ${v.originRepo ?? "this repository"}, so the Hub cannot confirm one was opened`, code: "publish_unconfirmed" });
      return done(200, "ok", { ok: true, pr_url: url, command: shown }, `${shown} opened ${url}`);
    } finally { busy.delete(key); }
  });

  // ready touches GitHub with this machine's gh login, so it lives on the loopback-only router, as stop, retry and resume do.
  act.post("/v1/runs/:source/:run/ready", async (c) => {
    const k = ids(c);
    const target = k ? `${k.source}/${k.run}` : "invalid";
    type S = 200 | 400 | 403 | 404 | 409 | 413 | 502;
    const done = (status: S, result: string, body: Record<string, unknown>, detail?: string) => { audit(db, { kind: "run.ready", target, result, detail: detail ?? String(body.code ?? body.error ?? "") }); return c.json(body, status); };
    if (!ctx.local(c)) return done(403, "refused", { error: "loopback JSON requests only", code: "loopback_only" });
    if (!sameOrigin(c)) return done(403, "refused", { error: "origin not allowed", code: "origin_not_allowed" });
    if (!k) return done(400, "refused", { error: "invalid run id", code: "invalid_run_id" });
    const refused = scopedRefusal(c, k.source, k.run, "runs:write"); if (refused) { audit(db, { kind: "run.ready", target, result: "refused", detail: `scoped ${refused.status}` }); return refused; }
    const actor = currentActor();
    const may = mayAct(actor, "publish"); if (!may.ok) return done(403, "refused", { error: may.why, code: may.code === "person_only" ? "person_only" : "role_cannot_approve" });
    const b = await readBody(c); if (b instanceof Response) return b;
    const v = runView(db, k.source, k.run);
    if (!v) return done(404, "refused", { error: "run not found", code: "run_not_found" });
    if (!v.ended || v.label !== DISPLAY_READY || !v.receipt) return done(409, "refused", { error: `only a finished run labelled ${DISPLAY_READY} with a sealed receipt can be marked ready`, code: "not_ready_for_review", display_label: v.label });
    const st = itemState(sql, v);
    if (!st.all_fair) return done(409, "refused", { error: "every item that holds the label must be decided fair on the current receipt first", code: "not_all_fair", open: st.items.filter((i) => i.decision !== "fair").map((i) => ({ id: i.id, kind: i.kind, file: i.file, decision: i.decision })) });
    const prev = sql.query("select * from run_ready where source_id = ? and run_id = ? and receipt_sha256 = ?").get(k.source, k.run, v.receipt) as ReadyRow | null;
    // Done before (comment and status both set): answered as before. A ready whose comment or status failed is retried: only the missing part is redone.
    if (prev && prev.comment_posted === 1 && prev.status_set === 1) return done(200, "unchanged", { ok: true, existing: true, pr_url: prev.pr_url, by: prev.actor, at: prev.created_at, comment_posted: true, status_set: true });
    const pm = PR_URL.exec(v.prUrl ?? "");
    if (!pm) return done(409, "refused", { error: "the run has no GitHub pull request", code: "no_pull_request" });
    const folder = runFolderOf(db, k.source, k.run); // local_repos, else the record index (a run in a Loki-managed worktree); the head rule below is unchanged
    const repoRow = folder ? { realpath: folder } : null;
    if (!repoRow) return done(404, "refused", { error: notLocalSentence("ready"), code: "repo_not_local" });
    // The pinned origin: this checkout's remote.origin.url, which must name the repository the run recorded in its signed prefix and the pull request's.
    const origin = (deps.originOf ?? readOriginUrl)(repoRow.realpath), originRepo = githubRepoFromUrl(origin);
    if (!origin || !originRepo || originRepo.toLowerCase() !== (v.originRepo ?? "").toLowerCase() || originRepo.toLowerCase() !== pm[1]!.toLowerCase()) return done(409, "refused", { error: "the checkout's origin, the run's repository and the pull request's repository differ", code: "origin_mismatch" });
    const gate = (deps.policy ?? ((dir, run) => policyGate(dir, "pr", process.env, undefined, undefined, run)))(repoRow.realpath, k.run);
    if (gate.decision === "deny") return done(403, "refused", { error: `the policy denies it: ${clean(gate.reason, 300)}`, code: "policy_denied" });
    if (gate.decision === "approval") return done(409, "refused", { error: `the policy requires an approval first: ${clean(gate.reason, 300)}`, code: "policy_requires_approval", ...(gate.record ? { decision_id: gate.record.id, approve: `loki policy approve ${gate.record.id}` } : {}) });
    // The commit the receipt sealed, from this machine's copy of the receipt; without it nothing is marked (fail closed), and GitHub is not called.
    const sealed = sealedHeadOf(repoRow.realpath, k.run, v.receipt);
    if ("error" in sealed) return done(409, "refused", { error: `the sealed commit cannot be confirmed: ${sealed.error}`, code: "receipt_unverifiable" });
    const key = `${k.source}/${k.run}`;
    if (busy.has(key)) return done(409, "refused", { error: "this run is already being marked ready", code: "busy" });
    busy.add(key);
    const dir = mkdtempSync(join(tmpdir(), "loki-ready-"));
    try {
      const gh = deps.gh ?? defaultGh;
      const view = await gh(["pr", "view", v.prUrl!, "--repo", originRepo, "--json", "url,number,state,isDraft,headRefName,headRefOid,body"]);
      if (view.code !== 0) return done(502, "error", { error: `gh pr view failed (exit ${view.code})`, code: "github_failed" });
      let pr: { url?: unknown; number?: unknown; state?: unknown; isDraft?: unknown; headRefName?: unknown; headRefOid?: unknown; body?: unknown };
      try { pr = JSON.parse(view.stdout.slice(0, 1_000_000)) as typeof pr; } catch { return done(502, "error", { error: "gh pr view returned unreadable output", code: "github_failed" }); }
      const branch = typeof pr.headRefName === "string" ? pr.headRefName : "", head = typeof pr.headRefOid === "string" ? pr.headRefOid : "";
      if (pr.url !== v.prUrl || String(pr.number) !== pm[2] || !BRANCH.test(branch) || branch.includes("..") || !SHA1.test(head)) return done(502, "error", { error: "gh pr view did not describe this pull request", code: "github_failed" });
      if (String(pr.state).toUpperCase() !== "OPEN") return done(409, "refused", { error: "the pull request is not open", code: "pr_not_open" });
      // Head drift: a push after the seal (by anyone) is code the receipt never covered, so nothing is marked, commented or given a status.
      if (!(await headCovered(repoRow.realpath, k.run, sealed, head))) return done(409, "refused", { error: "the pull request head is not the commit the receipt sealed; a push after the run is not covered by its receipt", code: "head_moved", sealed_head: sealed.head, pr_head: head }, `head_moved sealed ${sealed.head} pr ${head}`);
      const env: NodeJS.ProcessEnv = { ...process.env, _LOKI_ORIGIN_PINNED: "1", _LOKI_PINNED_ORIGIN: origin };
      delete env.LOKI_CONTROL_TOKEN;
      const script = deps.pushScript ?? DEFAULT_PUSH_SH;
      if (pr.isDraft === true) {
        // pr-ready replaces the body, so it is sent back as GitHub holds it now; the script checks the URL is the pinned owner's PR for the branch.
        const bodyFile = join(dir, "body.md"); writeFileSync(bodyFile, typeof pr.body === "string" ? pr.body : "");
        const r = runPrReady({ repoDir: repoRow.realpath, branch, bodyFile, url: v.prUrl!, pinnedOrigin: origin, scriptPath: script, env });
        if (!r.ok) return done(502, "error", { error: `the pull request was not marked ready: ${clean(r.reason, 300)}`, code: "github_failed" });
      }
      // The owner's name on this Hub is the computer's account name, which is nobody's business on GitHub; the comment is posted with the owner's own GitHub login anyway.
      const who = actorLabel(), a = currentActor(), shown = !a || a.kind === "owner" ? "the owner of this Loki Control Plane" : who, at = now().toISOString();
      // A retry redoes only what failed before: a comment already posted is never posted twice.
      let commented = prev?.comment_posted === 1;
      if (!commented) {
        const commentFile = join(dir, "comment.md"); writeFileSync(commentFile, acceptedComment(shown, v.receipt, st.items, at));
        try { commented = spawnSync("bash", [script, "comment", pm[2]!, commentFile], { env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" }).status === 0; } catch { commented = false; }
      }
      const statusSet = prev?.status_set === 1 || runReceiptStatus({ repoDir: repoRow.realpath, sha: head, state: "pending", description: acceptedDescription(shown), pinnedOrigin: origin, scriptPath: script, env });
      const accepted = st.items.map((i) => ({ id: i.id, kind: i.kind, file: i.file, by: i.decided_by, at: i.decided_at }));
      if (prev) sql.query("update run_ready set comment_posted = ?, status_set = ?, head_sha = ? where source_id = ? and run_id = ? and receipt_sha256 = ?").run(commented ? 1 : 0, statusSet ? 1 : 0, head, k.source, k.run, v.receipt);
      else sql.query("insert or ignore into run_ready (source_id, run_id, receipt_sha256, pr_url, head_sha, actor, items, comment_posted, status_set, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(k.source, k.run, v.receipt, v.prUrl!, head, who, JSON.stringify(accepted), commented ? 1 : 0, statusSet ? 1 : 0, at);
      return done(200, "ok", { ok: true, existing: false, ...(prev ? { retried: true } : {}), pr_url: v.prUrl, was_draft: pr.isDraft === true, comment_posted: commented, status_set: statusSet, status: { context: "loki/receipt", state: "pending", description: acceptedDescription(shown) }, accepted },
        `${prev ? "retried" : "marked"} ready ${v.prUrl} receipt ${v.receipt.slice(0, 12)} head ${head.slice(0, 12)} items ${accepted.map((a) => a.id).join(",")} comment ${commented} status ${statusSet}`);
    } finally {
      busy.delete(key);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
