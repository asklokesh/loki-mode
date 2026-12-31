// The three levels the Loki UI shows: an account, the projects under it (grouped by org), and the repositories of each project; plus what Loki and
// Claude Code know about one repository (its instruction files and Loki's notes) and the one write the UI makes there (the repository's CLAUDE.md, the
// file Claude Code itself reads, so instructions written in the UI work outside Loki too).
// Storage: one JSON file, ~/.loki/control/workspace.json (LOKI_WORKSPACE_FILE overrides). Reads follow the probe rule; writes are loopback JSON only.
// Tenancy (LOKI_TENANCY=1, lane A4): organisations and projects are read from the Control Plane store when it holds any (else the file, as before),
// and a save writes the file as before and the store too. Off: the file only, unchanged. Also mounted only then: GET /v1/whoami, /v1/org/members
// and /v1/org/tokens, which answer for the API token's own organisation.
// (New file: repos.ts lists repository names, memory.ts serves the focused project's run memory; neither owns grouping or repository instructions.)
import { createHash } from "node:crypto";
import type { workspaceImpact } from "../../../../../loki-ts/src/workspace/index.ts";
import { runCollect } from "../spawn.ts";
import { redactSecrets } from "../../../../../loki-ts/src/util/redact.ts";
import { sameOrigin } from "./session_control.ts";
import { goalCheckouts } from "./programs.ts";
import { loadWorkspaces, workspaceEnabled } from "../../../../../loki-ts/src/workspace/config.ts";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { isNull } from "drizzle-orm";
import type { Context } from "hono";
import { localRepos, runs } from "../../db/schema.ts";
import type { Db } from "../../db/migrate.ts";
import { awayStore } from "../actor.ts";
import { audit } from "../audit.ts";
import { actorLabel, currentActor, isLoopbackHost, requiredScope } from "../auth.ts";
import { listMembers, listTokens, ownerOrg, repoAccessLost, repoConflicts, revokeToken, tokenExpired, saveWorkspaceOrgs, storeWorkspaceOrgs } from "../../db/tenancy.ts";
import { managedWorktree, repoNames, startFolder } from "../repos.ts";
import { originOk } from "./start.ts";
import { probeAllowed, type RouteCtx } from "./index.ts";
import { CARES_FILES } from "../../../../../loki-ts/src/util/reviewer_brief.ts";
import { unsteadyOf } from "../../../../../loki-ts/src/e10ext/repomemory.ts";
import { importedRows, trustedKeys } from "../../../../../loki-ts/src/util/receipt_record.ts";
import { recordDir, repoId } from "../../../../../loki-ts/src/util/repo_record.ts";

export interface Project { id: string; name: string; repos: string[] }
export interface Org { id: string; name: string; projects: Project[] }
export interface Workspace { account: { name: string }; orgs: Org[] }

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/, MAX_BYTES = 200_000;
export const workspaceFile = (env: NodeJS.ProcessEnv = process.env): string => env["LOKI_WORKSPACE_FILE"] || join(homedir(), ".loki", "control", "workspace.json");
const accountName = (): string => { try { return userInfo().username || "me"; } catch { return "me"; } };
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() !== "" && v.length <= max ? v.trim() : null);

/** A workspace from untrusted JSON, or the reason it is refused. Unknown keys are dropped; ids must be short lowercase slugs, unique where they must be. */
export function parseWorkspace(raw: unknown): { ok: true; ws: Workspace } | { ok: false; error: string } {
  const o = raw as { account?: { name?: unknown }; orgs?: unknown } | null;
  const name = text(o?.account?.name, 80); if (!name) return { ok: false, error: "account.name must be 1 to 80 characters" };
  if (!Array.isArray(o?.orgs) || o!.orgs.length === 0 || o!.orgs.length > 50) return { ok: false, error: "orgs must hold 1 to 50 entries" };
  const orgs: Org[] = [], orgIds = new Set<string>();
  for (const x of o!.orgs as { id?: unknown; name?: unknown; projects?: unknown }[]) {
    const id = text(x?.id, 40), nm = text(x?.name, 80);
    if (!id || !ID.test(id) || orgIds.has(id) || !nm) return { ok: false, error: "each org needs a unique lowercase id and a name" };
    orgIds.add(id);
    if (!Array.isArray(x.projects) || x.projects.length > 200) return { ok: false, error: `org ${id}: projects must be a list of at most 200` };
    const projects: Project[] = [], pIds = new Set<string>();
    for (const p of x.projects as { id?: unknown; name?: unknown; repos?: unknown }[]) {
      const pid = text(p?.id, 40), pn = text(p?.name, 80);
      if (!pid || !ID.test(pid) || pIds.has(pid) || !pn) return { ok: false, error: `org ${id}: each project needs a unique lowercase id and a name` };
      pIds.add(pid);
      const repos = Array.isArray(p.repos) ? [...new Set((p.repos as unknown[]).filter((r): r is string => typeof r === "string" && r.length > 0 && r.length <= 200))].slice(0, 500) : [];
      projects.push({ id: pid, name: pn, repos });
    }
    orgs.push({ id, name: nm, projects });
  }
  return { ok: true, ws: { account: { name }, orgs } };
}
/** The saved workspace, or a first one: your account, one org, one project holding every repository that has a run. Never throws. */
export function loadWorkspace(known: string[], file = workspaceFile()): Workspace {
  try { if (existsSync(file)) { const p = parseWorkspace(JSON.parse(readFileSync(file, "utf8"))); if (p.ok) return p.ws; } } catch { /* unreadable: fall through to the default */ }
  return { account: { name: accountName() }, orgs: [{ id: "personal", name: "Personal", projects: [{ id: "default", name: "My project", repos: [...known] }] }] };
}
export function saveWorkspace(ws: Workspace, file = workspaceFile()): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(ws, null, 2) + "\n", { mode: 0o600 }); renameSync(tmp, file);
}
/** Short names of the repositories that have at least one run: the ones worth showing before anyone has organised anything. */
export function reposWithRuns(db: Db): string[] {
  const names = db.selectDistinct({ r: runs.originRepo }).from(runs).all().map((x) => (x.r ? x.r.split("/").pop() ?? "" : "")).filter(Boolean);
  return [...new Set(names)].sort();
}
/** Every repository the UI can name: the ones found on this machine plus the ones runs recorded. */
export const knownRepos = (db: Db, withRuns: string[] = reposWithRuns(db)): string[] => [...new Set([...repoNames(db), ...withRuns])].sort();
/** The repositories with runs that no project holds yet, so work is never invisible (a machine can hold hundreds of idle checkouts; those stay in the picker). */
export const unassigned = (ws: Workspace, withRuns: string[]): string[] => { const held = new Set(ws.orgs.flatMap((o) => o.projects.flatMap((p) => p.repos))); return withRuns.filter((r) => !held.has(r)); };

/** The folder names of the sources whose runs name no repository (a folder with no GitHub remote): source id to display name, never a path, so the
 *  Hub can say where that work is. A source whose folder was not found on this machine is left out. */
export function unnamedFolders(db: Db): Record<string, string> {
  const sources = new Set(db.selectDistinct({ s: runs.sourceId }).from(runs).where(isNull(runs.originRepo)).all().map((x) => x.s));
  return Object.fromEntries(db.select({ s: localRepos.sourceId, n: localRepos.name }).from(localRepos).all().filter((r) => sources.has(r.s)).map((r) => [r.s, r.n]));
}
/** The sources a repository name without a slash means among the work that names no repository: the folders of that name (any case). */
export function folderSources(db: Db, name: string): string[] {
  const n = name.toLowerCase();
  return Object.entries(unnamedFolders(db)).filter(([, v]) => v.toLowerCase() === n).map(([s]) => s);
}
/** The GitHub repositories this machine has a Loki record of (~/.loki/repos/github.com/<owner>/<name>/record.json), as owner/name in the record's own
 *  spelling. A record outlives this Hub's database, so a repository stays listed after the database is reset. Read only; never throws. */
export function recordedRepos(env: NodeJS.ProcessEnv = process.env): string[] {
  const root = join(env.HOME || homedir(), ".loki", "repos", "github.com"), out = new Set<string>();
  const ls = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
  for (const o of ls(root)) for (const n of ls(join(root, o))) {
    try {
      const j = JSON.parse(readFileSync(join(root, o, n, "record.json"), "utf8")) as { id?: unknown; display?: unknown };
      if (j.id === `github.com/${o}/${n}` && typeof j.display === "string" && j.display.toLowerCase() === `${o}/${n}`.toLowerCase()) out.add(j.display);
    } catch { /* not a record */ }
  }
  return [...out].sort();
}

/** The local directory of a registered repository (by display name), or null. Only directories Loki itself discovered are ever read or written. */
export function repoDirsOf(db: Db, name: string, repoDir = ""): string[] {
  // Runs name a repository "owner/repo" while discovery stores the folder name, so "owner/repo" also matches every
  // discovered folder whose origin remote is that owner/repo, whatever the folder is called (one called "repo" first), never one of Loki's own copies.
  const slash = name.indexOf("/"), short = slash > 0 ? name.slice(slash + 1) : name;
  const all = db.select({ name: localRepos.name, realpath: localRepos.realpath }).from(localRepos).all();
  const rows = all.filter((r) => r.name === name || (slash > 0 && originSlug(r.realpath) === name.toLowerCase() && (r.name === short || !managedWorktree(r.realpath)))).sort((a, b) => Number(b.name === name || b.name === short) - Number(a.name === name || a.name === short));
  const isDir = (d: string): boolean => { try { return statSync(d).isDirectory(); } catch { return false; /* moved or deleted */ } };
  const found = [...new Set(rows.map((r) => r.realpath))].filter(isDir);
  if (found.length || slash <= 0) return found;
  // nothing registered: the checkout a person last used Loki in. startFolder never gives one of Loki's own copies, so a writer never reaches a mirror.
  const used = startFolder(db, repoDir, name);
  return used && isDir(used) ? [used] : [];
}
/** "owner/repo" of a checkout's origin remote, lower case, read from its git config file (no git process), or null. */
export function originSlug(dir: string): string | null {
  let cfg = "";
  try {
    let gitDir = join(dir, ".git");
    if (statSync(gitDir).isFile()) { const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8")); if (!m) return null; gitDir = resolve(dir, m[1]!.trim()); const common = join(gitDir, "commondir"); if (existsSync(common)) gitDir = resolve(gitDir, readFileSync(common, "utf8").trim()); }
    cfg = readFileSync(join(gitDir, "config"), "utf8");
  } catch { return null; }
  const sec = /\[remote "origin"\]([^[]*)/.exec(cfg), url = sec && /^\s*url\s*=\s*(\S+)/m.exec(sec[1] ?? "");
  const m = url && /[/:]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url[1] ?? "");
  return m?.[1] ? m[1].toLowerCase() : null;
}
export const repoDirOf = (db: Db, name: string): string | null => repoDirsOf(db, name)[0] ?? null;
const INSTRUCTION_FILES = ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", "AGENTS.md"] as const;
const NOTE_DIRS = [".loki/memory", ".loki/learnings", ".claude/rules"] as const;
const readCapped = (p: string): { text: string; bytes: number; truncated: boolean } | null => { try { const st = statSync(p); if (!st.isFile()) return null; const b = readFileSync(p); return { text: b.subarray(0, MAX_BYTES).toString("utf8"), bytes: st.size, truncated: st.size > MAX_BYTES }; } catch { return null; } };
/** What is written down about one repository: the instruction files Claude Code reads, and Loki's own notes. Text is capped; nothing outside the repository is read. */
export function repoKnowledge(dir: string): { instructions: { path: string; bytes: number; truncated: boolean; text: string }[]; notes: { path: string; bytes: number; preview: string }[]; cares: { path: string; found: boolean; bytes: number }[]; unsteady: number } {
  const instructions = INSTRUCTION_FILES.flatMap((f) => { const r = readCapped(join(dir, f)); return r ? [{ path: f, ...r }] : []; });
  const notes: { path: string; bytes: number; preview: string }[] = [];
  for (const d of NOTE_DIRS) {
    let names: string[] = []; try { names = readdirSync(join(dir, d)).filter((n) => /\.(md|json|jsonl|txt)$/i.test(n)).sort().slice(0, 40); } catch { continue; }
    for (const n of names) { const r = readCapped(join(dir, d, n)); if (r) notes.push({ path: `${d}/${n}`, bytes: r.bytes, preview: r.text.slice(0, 600) }); }
  }
  // lstat: the reviewer skips a link on the base branch, so a link is not "found" here either
  const cares = CARES_FILES.map((path) => { try { const st = lstatSync(join(dir, path)); return { path, found: st.isFile(), bytes: st.isFile() ? st.size : 0 }; } catch { return { path, found: false, bytes: 0 }; } });
  const unsteady = unsteadyOf(dir).reduce((n, u) => n + u.tests.length, 0);
  return { instructions, notes, cares, unsteady };
}
/** Writes the repository's CLAUDE.md (temp file, then rename). The path is fixed: the UI can never name another file. */
export function writeInstructions(dir: string, content: string): void {
  const root = resolve(dir), target = join(root, "CLAUDE.md");
  if (!target.startsWith(root + sep)) throw new Error("path outside the repository");
  const tmp = `${target}.${process.pid}.tmp`; writeFileSync(tmp, content); renameSync(tmp, target);
}

/** Recompute the entire local snapshot on every request. The pin is a freshness
 * check, never approval to start a goal or change the configured workspace. */
async function reviewImpact(ctx: RouteCtx, c: Context) {
  const actor = currentActor();
  if (!ctx.peerIsLoopback(c) || !isLoopbackHost(c.req.header("host")) || !sameOrigin(c) ||
      (actor && actor.kind !== "owner") || (ctx.tenancy && !actor))
    return c.json({ error: "Local owner access required." }, 403);
  c.header("Cache-Control", "no-store");
  const { workspace, seed, pin, goal, repo } = c.req.query();
  const unavailable = () => c.json({ error: "Workspace review unavailable. Check the local configuration and checkouts." }, 409);
  try {
    if (!workspaceEnabled()) return unavailable();
    // A goal lives in one of the Hub's known checkouts. Match the displayed name exactly.
    const checkout = () => {
      if (goal === undefined && repo === undefined) return ctx.repoDir;
      if (!goal || !/^[a-f0-9]{16}$/.test(goal) || !repo) return null;
      const matches = goalCheckouts(ctx.db, ctx.repoDir).filter(c => c.name === repo);
      const dir = matches.length === 1 ? matches[0]!.dir : null;
      if (!dir) return null;
      const record = join(dir, ".loki", "milestones", goal + ".json");
      return lstatSync(record).isFile() ? dir : null;
    };
    const repoDir = checkout();
    if (!repoDir) return unavailable();
    const config = loadWorkspaces(undefined, repoDir, null);
    if (config.errors.length || !config.source) return unavailable();
    if (!workspace && !seed && !pin) return c.json({ workspaces: Object.entries(config.workspaces).map(([name, ws]) =>
      ({ name, repos: (ws.repos ?? []).map(entry => entry.repo) })) });
    if (!workspace || !seed || !Object.hasOwn(config.workspaces, workspace) || (pin !== undefined && !/^[a-f0-9]{64}$/.test(pin)))
      return c.json({ error: "Choose a configured workspace and starting repository." }, 400);
    const ws = config.workspaces[workspace]!;
    if (!ws.repos?.some(entry => entry.repo === seed)) return c.json({ error: "Choose a repository in this workspace." }, 400);
    if (ws.repos.length > 20 || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(workspace) ||
        !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(seed) || seed.startsWith("-")) return unavailable();
    const ran = await runCollect([ctx.startBin ?? "loki", "workspace", "impact", workspace, seed, "--snapshot-json"], repoDir, 30_000);
    if (ran.exit !== 0 || ran.stdout.length >= 65_536) return unavailable();
    const { preview, revisions, config: source } = JSON.parse(ran.stdout) as ReturnType<typeof workspaceImpact> & { config: string };
    if (source !== config.source.sha256 || preview.workspace !== workspace || preview.seed !== seed ||
        preview.advisory !== true || revisions.length !== ws.repos.length ||
        revisions.some(([name, head], i) => name !== ws.repos![i]!.repo || (head !== null && !/^[a-f0-9]{40,64}$/.test(head))))
      return unavailable();
    if (checkout() !== repoDir || loadWorkspaces(undefined, repoDir, null).source?.sha256 !== config.source.sha256) return unavailable();
    const payload = JSON.stringify(preview);
    if (redactSecrets(payload) !== payload || payload.includes(ctx.repoDir) || payload.includes(repoDir) ||
        ws.repos.some(entry => entry.path && payload.includes(entry.path))) return unavailable();
    const digest = createHash("sha256").update(JSON.stringify([goal, repo, repoDir, config.source.sha256, revisions, preview])).digest("hex");
    if (pin !== undefined && (pin !== digest || preview.unconfirmed.length))
      return c.json({ error: "Review is stale or a checkout is unconfirmed. Preview again." }, 409);
    const unresolved = preview.unconfirmed.length > 0 || revisions.some(([, head]) => !head);
    if (pin !== undefined && unresolved) return unavailable();
    return c.json({ ...preview, pin: unresolved ? null : digest });
  } catch { return unavailable(); }
}

export function mount(ctx: RouteCtx): void {
  const { app, act, db, local } = ctx, deny = { error: "loopback only without a token" };
  const body = async (c: Context): Promise<{ ok: true; json: unknown } | { ok: false; res: Response }> => {
    if (!local(c)) return { ok: false, res: c.json({ error: "loopback JSON requests only" }, 403) };
    if (!originOk(c.req.header("origin"))) return { ok: false, res: c.json({ error: "origin not allowed" }, 403) };
    const t = await c.req.text(); if (t.length > MAX_BYTES + 2000) return { ok: false, res: c.json({ error: "body too large" }, 413) };
    try { return { ok: true, json: JSON.parse(t) }; } catch { return { ok: false, res: c.json({ error: "invalid JSON" }, 400) }; }
  };
  // tenancy on and the store holds organisations: they replace the file's; the account name still comes from the file (or this machine's user)
  const current = (active: string[]): Workspace & { discovery?: "stale" } => {
    const ws = loadWorkspace(active);
    if (!ctx.tenancy) return ws;
    try {
      const orgs = storeWorkspaceOrgs(db);
      return orgs ? { account: ws.account, orgs } : ws;
    } catch {
      return { ...ws, discovery: "stale" };
    }
  };
  app.get("/v1/workspace", (c) => {
    if (!probeAllowed(ctx, c)) return c.json(deny, 403);
    if (c.req.query("impact") === "1") return reviewImpact(ctx, c);
    const active = reposWithRuns(db), ws = current(active);
    return c.json({ ...ws, repos: knownRepos(db, active), unassigned: unassigned(ws, active), folders: unnamedFolders(db), recorded: recordedRepos() });
  });
  act.put("/v1/workspace", async (c) => {
    const b = await body(c); if (!b.ok) return b.res;
    const p = parseWorkspace(b.json); if (!p.ok) { audit(db, { kind: "workspace.save", result: "refused", detail: p.error }); return c.json({ error: p.error }, 400); }
    // tenancy (S3): a save that drops an organisation's owner/repo entry would silently remove that repository's access; refuse it, write nothing
    // #991: only a store that holds an organisation beside the owner's own is written; a one-person Hub keeps its grouping in the file, as it always did
    let inStore = false;
    let lost: string[] = [], clash: string[] = [];
    try {
      inStore = !!ctx.tenancy && storeWorkspaceOrgs(db) !== null;
      if (inStore) {
        lost = repoAccessLost(db, p.ws.orgs);
        clash = repoConflicts(db, p.ws.orgs);
      }
    } catch {
      audit(db, { kind: "workspace.save", result: "refused", detail: "workspace access could not be checked" });
      const said = "Who has access to what could not be read from this Hub's database, so nothing was saved.";
      return c.json({ error: said, code: "workspace_unconfirmed", plain: said, who_fixes: "owner", raw: said,
        action: "Ask the person who runs this Hub to restart it, and to restore its database from a backup if it still cannot be read. Then save again." }, 503);
    }
    if (clash.length) { audit(db, { kind: "workspace.save", result: "refused", detail: `repository in two organisations: ${clash.join(", ")}` }); return c.json({ error: `a repository can belong to one organisation only (${clash.join(", ")})`, code: "repo_in_two_orgs", repos: clash }, 409); }
    if (lost.length) { audit(db, { kind: "workspace.save", result: "refused", detail: `would remove repository access: ${lost.join(", ")}` }); return c.json({ error: `this save would remove repository access (${lost.join(", ")}); keep those owner/repo entries, or remove access with loki control tenancy`, code: "repo_access_would_be_removed", repos: lost }, 409); }
    try { saveWorkspace(p.ws); } catch (e) { return c.json({ error: `could not save: ${(e as Error).message}` }, 500); }
    let storeErr = ""; // tenancy: the file is saved either way; a store that cannot be written is recorded, never a failed save
    if (inStore) { try { saveWorkspaceOrgs(db, p.ws.orgs); } catch (e) { storeErr = `; the store was not updated: ${(e as Error).message}`; } }
    audit(db, { kind: "workspace.save", result: "saved", detail: `${p.ws.orgs.length} org(s), ${p.ws.orgs.reduce((a, o) => a + o.projects.length, 0)} project(s)${storeErr}` });
    const active = reposWithRuns(db), ws = ctx.tenancy ? current(active) : p.ws;
    return c.json({ ...ws, repos: knownRepos(db, active), unassigned: unassigned(ws, active) });
  });
  if (ctx.tenancy) {
    // The caller's own organisation: a token's, or the owner's tenant.
    const scoped = (c: Context) => { const a = currentActor(); return a && a.kind !== "owner" ? a : null; };
    const orgHere = (c: Context): string => scoped(c)?.orgId ?? (c.req.query("org") || ownerOrg(db) || ""); // the owner may name one; a token has its own
    const appCheckScope = requiredScope("GET", "/v1/runs/:source/:run/app-proof/run", app !== act);
    app.get("/v1/whoami", (c) => {
      const a = scoped(c);
      if (!a) return c.json({ kind: "owner", actor: actorLabel(), org: ownerOrg(db) });
      return c.json({ kind: a.kind, actor: a.label, org: a.orgId, user: a.userId, role: a.role, scopes: a.scopes, token_id: a.tokenId, held_to: a.repos,
        can_read_app_checks: !!appCheckScope && a.scopes.includes(appCheckScope), company: a.company ? { id: a.company.id, role: a.company.role } : null });
    });
    app.get("/v1/org/members", (c) => { const org = orgHere(c); return c.json({ org, members: listMembers(db, org) }); });
    // review 4 item 1: tables that cannot be read give unknown counts, never a 500 (rule 3)
    app.get("/v1/tenancy", (c) => { try { const ts = listTokens(db, { all: true }), now = Date.now(); return c.json({ on: true, tokens: ts.length, active: ts.filter((t) => !t.revoked_at && !tokenExpired(t.expires_at, now)).length }); } catch { return c.json({ on: true, tokens: null, active: null }); } });
    app.get("/v1/org/tokens", (c) => { const org = orgHere(c); return c.json({ org, tokens: listTokens(db, { orgId: org, all: true }) }); });
    // Revoke a key, or end a sign-in. An admin reaches the keys of people and programs; an owner's key and a service's key are the Hub's owner's alone.
    app.post("/v1/org/tokens/:id/revoke", (c) => {
      if (awayStore.getStore()) return c.json({ error: "This is changed on the computer that runs this Hub, not through its away address.", code: "home_only" }, 403);
      const org = orgHere(c), a = scoped(c), id = c.req.param("id"), rows = () => listTokens(db, { orgId: org, all: true });
      const key = org ? rows().find((t) => t.id === id) : undefined; // an empty organisation would list every one's
      if (!key) return c.json({ error: "no such key" }, 404);
      const refuse = (status: 400 | 403, error: string) => { if (!key.revoked_at) audit(db, { kind: "tenancy.token.revoke", target: id, result: "refused", detail: key.name, org }); return c.json({ error }, status); };
      if (a?.tokenId === id) return refuse(400, "This is the sign-in you are using. Sign out instead.");
      const role = key.user_id ? listMembers(db, org).find((m) => m.user_id === key.user_id)?.role : key.role;
      if (a && !["viewer", "member", "operator", "admin"].includes(role ?? "")) return refuse(403, "Only the person who runs this Hub revokes this key.");
      if (!key.revoked_at) {
        revokeToken(db, { ref: id, orgId: org });
        audit(db, { kind: "tenancy.token.revoke", target: id, result: "ok", detail: key.name, org });
      }
      return c.json({ org, tokens: rows() });
    });
  }
  app.get("/v1/repo/knowledge", (c) => {
    if (!probeAllowed(ctx, c)) return c.json(deny, 403);
    const name = c.req.query("repo") ?? "", dir = name ? repoDirOf(db, name) : null;
    if (!dir) return c.json({ error: "not a repository Loki has seen on this machine", code: "repo_unknown", repo: name }, 404);
    return c.json({ repo: name, ...repoKnowledge(dir) });
  });
  // the runs loaded from another machine's export (`loki runs --import`): read apart, so no count of this machine's runs ever holds them
  app.get("/v1/repo/imported", (c) => {
    if (!probeAllowed(ctx, c)) return c.json(deny, 403);
    const name = c.req.query("repo") ?? "", dir = name ? repoDirOf(db, name) : null;
    if (!dir) return c.json({ repo: name, runs: [] });
    return c.json({ repo: name, runs: importedRows(recordDir(repoId(dir)), { trusted: trustedKeys(dir).keys }) });
  });
  act.put("/v1/repo/instructions", async (c) => {
    const b = await body(c); if (!b.ok) return b.res;
    const name = text((b.json as { repo?: unknown } | null)?.repo, 200), content = (b.json as { content?: unknown } | null)?.content;
    if (!name || typeof content !== "string" || content.length > MAX_BYTES) return c.json({ error: `repo and content (at most ${MAX_BYTES} characters) are required` }, 400);
    const dirs = repoDirsOf(db, name), dir = dirs[0]; if (!dir) return c.json({ error: "not a repository Loki has seen on this machine", code: "repo_unknown", repo: name }, 404);
    if (dirs.length > 1) { audit(db, { kind: "repo.instructions", target: name, result: "refused", detail: `${dirs.length} checkouts share this name` }); return c.json({ error: `${dirs.length} checkouts on this machine are named ${name}; edit CLAUDE.md in the one you mean` }, 409); } // a write must never land in a checkout the person did not mean
    try { writeInstructions(dir, content); } catch (e) { audit(db, { kind: "repo.instructions", target: name, result: "error", detail: (e as Error).message }); return c.json({ error: `could not write CLAUDE.md: ${(e as Error).message}` }, 500); }
    audit(db, { kind: "repo.instructions", target: name, result: "saved", detail: `${content.length} characters` });
    return c.json({ repo: name, ...repoKnowledge(dir) });
  });
}
