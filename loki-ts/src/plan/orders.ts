// Work orders (#965): the goal cut into a graph of orders, each with its repository, its own acceptance lines, what it needs from other orders and what it hands
// over. New file: it is built from the program mode commands/issues_epic.ts parsed as one more kind of split, and from the workspace rules of
// autonomy/lib/workspace.py (which repositories belong together, and which comes after which). A model makes the cut; the checks here are code.
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { extractJson, graphOrder, NO_JSON_REASON, oneLine, readSlice, strList, type Slice } from "../commands/issues_epic.ts";
import { isPhase, PHASES, type Phase } from "../knowledge/change_order.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { workspaceRootOk } from "../util/knowledge.ts";
import { lokiYamlTexts } from "../util/yaml_key.ts";
import type { OrderInput, ProductPlan, TechnicalPlan } from "./record.ts";

/** One work order as the planner writes it. `repo` absent: the goal's home repository, named ".". */
export interface WorkOrder extends Slice {
  /** The goal line ids this order shows. */
  lines?: string[];
  /** An earlier order this one replaces; it takes over that order's lines. */
  supersedes?: string;
  /** The old-behaviour test files this order writes; sealed once it has landed. */
  seals?: string[];
  repo?: string;
  /** The repositories its acceptance needs built side by side. */
  needs?: string[];
  inputs?: OrderInput[];
  hands_over?: string[];
  /** A change of an interface other repositories use: which step of the change order this order is (knowledge/change_order.ts). */
  phase?: Phase;
}
export interface DroppedLine { line: string; reason: string }
export interface ExcludedFile { file: string; reason: string }
export interface RoundExtras { inventory?: string[]; exclude?: ExcludedFile[]; product?: ProductPlan; technical?: TechnicalPlan }
/** A repository name a planner may give: a folder or repository name, or owner/name. */
export const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})?$|^\.$/;

/** What the checks need to know of the goal. `lines`: its lines, and whether an order still has to carry each. Left out: the graph's own rules only. */
export interface RoundContext {
  /** Every goal line id an order may name. */
  known?: readonly string[];
  /** The open goal lines: each needs at least one order in this round, or a proposed drop. */
  open?: readonly string[];
  /** Orders of earlier rounds an input or a replacement may name. */
  earlier?: readonly { id: string; repo: string }[];
  /** The plans this goal already has (rounds after the first). */
  technical?: TechnicalPlan | null;
  /** The first round writes both plans. */
  first?: boolean;
}
export type Round =
  | ({ ok: true; orders: WorkOrder[]; dropped: DroppedLine[]; complete?: undefined } & RoundExtras)
  | ({ ok: true; orders: []; dropped: DroppedLine[]; complete: string } & RoundExtras)
  | { ok: false; reason: string };

/** A goal line id as the record writes it: "l2" is "L2". Anything else is left as it is. */
const lineId = (s: string): string => (/^l\d+$/.test(s) ? s.toUpperCase() : s);
const str = (v: unknown): string => (typeof v === "string" ? oneLine(v) : "");
const rows = (v: unknown): Record<string, unknown>[] | null => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)) : null);
/** The product plan: who it is for, and what each part must do, tied to the goal's lines. A sentence when it cannot be used. */
export function productPlanOf(v: unknown, lines: readonly string[] = []): ProductPlan | string {
  const o = v as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object") return 'the first round needs a "product" plan';
  const for_whom = str(o["for_whom"]);
  if (!for_whom) return 'the product plan needs "for_whom": who the result is for';
  const parts = (rows(o["parts"]) ?? []).map((p) => ({ name: str(p["name"]), must_do: strList(p["must_do"], Infinity, true) ?? [], lines: (strList(p["lines"], Infinity) ?? []).map((x) => x.toUpperCase()) }));
  if (!parts.length || parts.some((p) => !p.name || !p.must_do.length)) return 'the product plan needs "parts", each with a name and what it must do';
  const covered = new Set(parts.flatMap((p) => p.lines));
  const missing = lines.filter((l) => !covered.has(l));
  if (missing.length) return `the product plan leaves out goal line${missing.length === 1 ? "" : "s"} ${missing.join(", ")}: name each line in the part it belongs to`;
  return { for_whom, parts, not_included: strList(o["not_included"], Infinity, true) ?? [] };
}
/** The technical plan: the structure, the named interfaces between parts and repositories, the data and the risks. A sentence when it cannot be used. */
export function technicalPlanOf(v: unknown): TechnicalPlan | string {
  const o = v as Record<string, unknown> | null | undefined;
  if (!o || typeof o !== "object") return 'the first round needs a "technical" plan';
  const structure = str(o["structure"]);
  if (!structure) return 'the technical plan needs "structure"';
  const interfaces = (rows(o["interfaces"]) ?? []).map((x) => ({ name: str(x["name"]), between: strList(x["between"], Infinity) ?? [], contract: str(x["contract"]) }));
  if (interfaces.some((x) => !x.name || x.between.length < 2 || !x.contract)) return 'each interface in the technical plan needs a "name", the two sides in "between" and its "contract"';
  if (new Set(interfaces.map((x) => x.name)).size !== interfaces.length) return "two interfaces in the technical plan have the same name";
  const risks = (rows(o["risks"]) ?? []).map((x) => ({ risk: str(x["risk"]), answer: str(x["answer"]) })).filter((x) => x.risk);
  return { structure, interfaces, data: str(o["data"]) || "no data changes", risks };
}

function readOrder(r: unknown, at: string, seen: Set<string>): WorkOrder | string {
  const base = readSlice(r, at, seen);
  if (typeof base === "string") return base.replace("slice ids", "order ids").replace("duplicate slice id", "duplicate order id");
  const o = r as Record<string, unknown>;
  const lines = o["lines"] === undefined ? [] : strList(o["lines"], Infinity);
  if (!lines) return `${base.id}: lines must be a list of goal line ids`;
  const sup = o["supersedes"];
  if (sup !== undefined && sup !== null && !str(sup)) return `${base.id}: supersedes must be the id of an earlier order`;
  const seals = o["seals"] === undefined || o["seals"] === null ? [] : strList(o["seals"], Infinity);
  if (!seals) return `${base.id}: seals must be a list of test file paths`;
  const repo = o["repo"] === undefined || o["repo"] === null ? "" : typeof o["repo"] === "string" ? o["repo"].trim() : "?";
  if (repo && !REPO_NAME_RE.test(repo)) return `${base.id}: repo must be the name of one repository`;
  const needs = o["needs"] === undefined || o["needs"] === null ? [] : strList(o["needs"], Infinity);
  if (!needs || needs.some((n) => !REPO_NAME_RE.test(n))) return `${base.id}: needs must be a list of repository names`;
  const phase = o["phase"];
  if (phase !== undefined && phase !== null && !isPhase(phase)) return `${base.id}: phase must be one of ${PHASES.join(", ")}`;
  const given = o["inputs"] === undefined || o["inputs"] === null ? [] : rows(o["inputs"]);
  if (!given) return `${base.id}: inputs must be a list of {"from","what"}`;
  const inputs = given.map((x): OrderInput => ({ from: str(x["from"]), what: str(x["what"]), ...(str(x["interface"]) ? { interface: str(x["interface"]) } : {}) }));
  if (inputs.some((x) => !x.from || !x.what)) return `${base.id}: each input names the order it comes from in "from" and what it is in "what"`;
  const hands = o["hands_over"] === undefined || o["hands_over"] === null ? [] : strList(o["hands_over"], Infinity, true);
  if (!hands) return `${base.id}: hands_over must be a list of what the order leaves for the orders after it`;
  return { ...base, lines: lines.map(lineId), ...(str(sup) ? { supersedes: str(sup) } : {}), ...(seals.length ? { seals } : {}), ...(repo && repo !== "." ? { repo } : {}), ...(needs.length ? { needs: [...new Set(needs)] } : {}), ...(isPhase(phase) ? { phase } : {}), inputs, hands_over: hands };
}
/** The rules a graph of orders has to meet, or the sentence for the first one it breaks: every named order is there, no cycle, every open goal line is in at
 *  least one order, and every hand-over between two repositories goes through an interface the technical plan names. Pure. */
export function graphProblem(orders: readonly WorkOrder[], ctx: RoundContext, technical: TechnicalPlan | null, dropped: readonly DroppedLine[] = []): string | null {
  const here = new Map(orders.map((o) => [o.id, o]));
  const earlier = new Map((ctx.earlier ?? []).map((e) => [e.id, e.repo]));
  for (const o of orders) {
    for (const d of o.depends_on) if (!here.has(d) && !earlier.has(d)) return `${o.id} depends on unknown order ${d}`;
    for (const i of o.inputs ?? []) if (!here.has(i.from) && !earlier.has(i.from)) return `${o.id} takes an input from unknown order ${i.from}`;
  }
  const g = graphOrder(orders.map((o) => ({ id: o.id, depends_on: [...o.depends_on, ...(o.inputs ?? []).map((i) => i.from)].filter((d) => here.has(d)) })));
  if (!g.ok) return `dependency cycle among ${g.cycle.join(", ")}`;
  const carried = new Set(orders.flatMap((o) => o.lines ?? []).map((l) => l.toUpperCase()));
  const let_go = new Set(dropped.map((d) => d.line.toUpperCase()));
  const left = (ctx.open ?? []).filter((l) => !carried.has(l) && !let_go.has(l));
  if (left.length) return `goal line${left.length === 1 ? "" : "s"} ${left.join(", ")} ${left.length === 1 ? "is" : "are"} in no order: every open line needs at least one order that shows it, or a proposed drop with a reason`;
  const named = technical?.interfaces ?? [];
  const joins = (a: string, b: string, name?: string): boolean => named.some((x) => (name === undefined || x.name === name) && x.between.includes(a) && x.between.includes(b));
  const repoOf = (id: string): string => here.get(id)?.repo ?? earlier.get(id) ?? ".";
  for (const o of orders) {
    const mine = o.repo ?? ".";
    for (const from of new Set([...o.depends_on, ...(o.inputs ?? []).map((i) => i.from)])) {
      const other = repoOf(from);
      if (other === mine) continue;
      const input = (o.inputs ?? []).find((i) => i.from === from);
      if (!input?.interface) return `${o.id} (${mine}) takes from ${from} (${other}) in another repository without naming the interface: give the input an "interface" the technical plan names`;
      if (!joins(mine, other, input.interface)) return `${o.id} names the interface ${input.interface} between ${mine} and ${other}, which the technical plan does not have`;
    }
    for (const n of o.needs ?? []) if (n !== mine && !joins(mine, n)) return `${o.id} needs ${n} built beside ${mine}, and the technical plan names no interface between them`;
  }
  return null;
}
/** The planner's answer for one round, read and checked. Never repaired into something the planner did not say; a refusal is one sentence it can act on. */
export function parseRound(text: string, ctx: RoundContext = {}): Round {
  const j = extractJson(text) as Record<string, unknown> | undefined;
  if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, reason: NO_JSON_REASON };
  const no = (reason: string): Round => ({ ok: false, reason });
  const pairs = <K extends string>(v: unknown, key: K, what: string, need: (id: string) => string): ({ [P in K]: string } & { reason: string })[] | string => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) return `"${what}" must be a list of {"${key}","reason"}`;
    const out: ({ [P in K]: string } & { reason: string })[] = [];
    for (const x of v as (Record<string, unknown> | null)[]) {
      const id = str(x?.[key]);
      if (!id) return `each "${what}" entry names ${key === "line" ? "a goal line id" : "an inventoried file"} in "${key}"`;
      const reason = str(x?.["reason"]);
      if (!reason) return need(id);
      out.push({ [key]: key === "line" ? lineId(id) : id, reason } as { [P in K]: string } & { reason: string });
    }
    return out;
  };
  const dropped = pairs(j["dropped"], "line", "dropped", (id) => `dropping goal line ${id} needs a written reason`);
  if (typeof dropped === "string") return no(dropped);
  const exclude = pairs(j["exclude"], "file", "exclude", (id) => `excluding ${id} needs a written reason`);
  if (typeof exclude === "string") return no(exclude);
  const inventory = j["inventory"] === undefined || j["inventory"] === null ? [] : strList(j["inventory"], Infinity);
  if (!inventory) return no('"inventory" must be a list of path patterns');
  const extras: RoundExtras = { ...(inventory.length ? { inventory } : {}), ...(exclude.length ? { exclude } : {}) };
  if (ctx.first) {
    const product = productPlanOf(j["product"], ctx.known ?? []);
    if (typeof product === "string") return no(product);
    const technical = technicalPlanOf(j["technical"]);
    if (typeof technical === "string") return no(technical);
    Object.assign(extras, { product, technical });
  } else if (j["technical"] !== undefined && j["technical"] !== null) {
    const technical = technicalPlanOf(j["technical"]);
    if (typeof technical === "string") return no(technical);
    extras.technical = technical;
  }
  const raw = j["orders"];
  if (j["complete"] === true) {
    if (raw !== undefined && !(Array.isArray(raw) && raw.length === 0)) return no('a complete answer has "orders": []');
    const account = typeof j["account"] === "string" ? j["account"].trim() : "";
    return account ? { ok: true, orders: [], dropped, complete: account, ...extras } : no('a complete answer needs an "account" of what was delivered and what was not');
  }
  if (!Array.isArray(raw)) return no('the JSON has no "orders" array');
  if (!raw.length) return no('a round needs at least 1 order, or {"complete":true,"orders":[],"account":"..."}');
  const orders: WorkOrder[] = [];
  const seen = new Set<string>();
  for (const [k, r] of raw.entries()) {
    const one = readOrder(r, `order ${k + 1}`, seen);
    if (typeof one === "string") return no(one);
    orders.push(one);
  }
  const why = graphProblem(orders, ctx, extras.technical ?? ctx.technical ?? null, dropped);
  if (why) return no(why);
  const linked = orders.map((o) => ({ ...o, depends_on: [...new Set([...o.depends_on, ...(o.inputs ?? []).map((i) => i.from).filter((d) => seen.has(d))])] })); // taking an input is waiting for it
  const g = graphOrder(linked.map((o) => ({ ...o, depends_on: o.depends_on.filter((d) => seen.has(d)) })));
  return { ok: true, orders: g.ok ? g.order : linked, dropped, ...extras };
}

// ---------- where orders may be built at the same time ----------
/** A write scope entry as a path prefix: "./src/a.ts" is "src/a.ts"; "src/" and "src" both cover everything under src. */
const scopeKey = (s: string): string => s.trim().replace(/^\.\//, "").replace(/\/+$/, "");
export const inScope = (path: string, scope: readonly string[]): boolean => scope.some((s) => { const k = scopeKey(s); return k !== "" && (path === k || path.startsWith(`${k}/`)); });
/** Two write scopes overlap when one names a path the other names or holds; an empty scope overlaps everything (that order runs alone). */
export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (!a.length || !b.length) return true;
  return a.some((x) => b.some((y) => { const p = scopeKey(x), q = scopeKey(y); return p === "" || q === "" || p === q || p.startsWith(`${q}/`) || q.startsWith(`${p}/`); }));
}

// ---------- the repositories that belong together (loki.yaml workspaces) ----------
export interface WorkspaceRepo { name: string; dir: string; after: string[] }
const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
/** The workspace this checkout is a member of (loki.yaml `workspaces:`, the block `loki workspace` reads), as the other member repositories a goal may change
 *  and what each comes after. Null: no workspace names this checkout, or two do (then --repo says which). Members with no checkout here are left out, and so is
 *  one whose folder is outside this repository's parent folder and ~/.loki/repos: loki.yaml is committed, so whoever wrote the repository would choose what else
 *  on this machine a goal reads and changes. The person names such a folder themselves, with --repo. */
export interface Workspace { name: string; after: string[]; repos: WorkspaceRepo[]; missing: string[]; outside: string[] }
export function workspaceOf(repoDir: string, env: NodeJS.ProcessEnv = process.env): Workspace | null {
  const here = real(repoDir);
  const slug = /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(readOriginUrl(repoDir) ?? "")?.[1]?.toLowerCase() ?? "";
  const found: Workspace[] = [];
  for (const text of lokiYamlTexts(repoDir)) {
    let doc: unknown;
    try { doc = Bun.YAML.parse(text); } catch { continue; }
    const all = (doc as { workspaces?: unknown } | null)?.workspaces;
    if (!all || typeof all !== "object" || Array.isArray(all)) continue;
    for (const [name, ws] of Object.entries(all as Record<string, { repos?: unknown } | null>)) {
      const entries = (rows(ws?.repos) ?? []).map((e) => {
        const repo = str(e["repo"]);
        const path = str(e["path"]).replace(/^~(?=\/|$)/, homedir());
        const dir = path ? resolve(repoDir, path) : join(homedir(), ".loki", "repos", repo.replace("/", "__"));
        return { repo, dir, after: strList(e["after"], Infinity) ?? [] };
      }).filter((e) => e.repo);
      const isHome = (e: { repo: string; dir: string }): boolean => real(e.dir) === here || (slug !== "" && e.repo.toLowerCase() === slug);
      const home = entries.find(isHome);
      if (!home) continue;
      const nameOf = (repo: string): string => (repo === home.repo ? "." : repo.split("/").pop()!);
      const others = entries.filter((e) => e !== home);
      const here0 = others.filter((e) => existsSync(join(e.dir, ".git")));
      const inside = here0.filter((e) => workspaceRootOk(repoDir, e.dir, env));
      found.push({ name, after: home.after.map(nameOf), outside: here0.filter((e) => !inside.includes(e)).map((e) => `${e.repo} (${e.dir})`), repos: inside.map((e) => ({ name: nameOf(e.repo), dir: e.dir, after: e.after.map(nameOf) })), missing: others.filter((e) => !existsSync(join(e.dir, ".git"))).map((e) => e.repo) });
    }
  }
  return found.length === 1 ? found[0]! : null;
}
/** The workspace's own rule on the graph: an order in a repository waits for every order of the repositories that repository comes after, unless that order
 *  already waits for it. Pure. */
export function withWorkspaceOrder(orders: readonly WorkOrder[], repos: readonly WorkspaceRepo[], home: readonly string[] = []): WorkOrder[] {
  const after = new Map<string, readonly string[]>([...repos.map((r) => [r.name, r.after] as const), [".", home]]);
  const out = orders.map((o) => ({ ...o, depends_on: [...o.depends_on] }));
  const byId = new Map(out.map((o) => [o.id, o]));
  const waitsOn = (id: string, target: string, seen = new Set<string>()): boolean => { if (id === target) return true; if (seen.has(id)) return false; seen.add(id); return (byId.get(id)?.depends_on ?? []).some((d) => waitsOn(d, target, seen)); };
  for (const o of out) for (const b of out) if (o !== b && (after.get(o.repo ?? ".") ?? []).includes(b.repo ?? ".") && !o.depends_on.includes(b.id) && !waitsOn(b.id, o.id)) o.depends_on.push(b.id);
  return out;
}
