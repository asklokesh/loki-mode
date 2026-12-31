// Work orders (#965): the goal cut into a graph of orders, each with its repository, its own acceptance lines, what it needs from other orders and what it hands
// over. New file: it is built from the program mode commands/issues_epic.ts parsed as one more kind of split, and from the workspace rules of
// autonomy/lib/workspace.py (which repositories belong together, and which comes after which). A model makes the cut; the checks here are code.
import { existsSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { isFlagStep, isOrderStep, isPhase, ORDER_STEPS, PHASES, type OrderStep, type Phase } from "../knowledge/change_order.ts";
import { readOriginUrl } from "../util/engine_origin.ts";
import { workspaceRootOk } from "../util/knowledge.ts";
import { ghHost, slugOnHost } from "../util/code_host.ts";
import { loadWorkspaces, workspaceEnabled, type Workspace as Declared, type WorkspaceConfig, type WorkspaceSource } from "../workspace/config.ts";
import { checkoutOf, orderRepos } from "../workspace/select.ts";
import type { OrderInput, ProductPlan, TechnicalPlan } from "./record.ts";

// ---------- one slice of a split, or the shared fields of a work order (commands/issues_epic.ts splits one issue with these too) ----------
export interface Slice {
  id: string;
  title: string;
  acceptance: string[];
  depends_on: string[];
  files: string[];
  /** Paths the model listed that were dropped (past the 50-path cap, or too long to be a path); the slice task says how many. */
  files_dropped?: number;
}
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const oneLine = (s: string): string => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();

/** The JSON object in the reply: the whole text, else each fenced block from the last one back (a reply log can repeat the split, fl24), else first "{" to last "}". */
export function extractJson(text: string): unknown {
  const tries = [text.trim()];
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  for (const f of fences.reverse()) tries.push(f[1]!.trim());
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  for (const t of tries) {
    try {
      return JSON.parse(t) as unknown;
    } catch {
      /* next candidate */
    }
  }
  return undefined;
}

const PATH_MAX = 500;
/** A list of strings, repaired instead of refused (FireLater#24: one 520-character criterion threw the whole split away). Each entry goes on one
 *  line; empty, non-string and duplicate entries are dropped. With `merge` (criteria) nothing the model wrote is lost: no entry is shortened, and
 *  entries past `max` are joined into the last one kept. Without it (paths, ids) an entry over PATH_MAX characters cannot be a path and is dropped,
 *  as are entries past `max`. Null only for a non-list. */
export const strList = (v: unknown, max: number, merge = false): string[] | null => {
  if (!Array.isArray(v)) return null;
  const items = [...new Set(v.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "" && (merge || x.length <= PATH_MAX)))];
  if (merge && items.length > max) items.splice(max - 1, items.length, items.slice(max - 1).join("; "));
  return items.slice(0, max);
};

export const NO_JSON_REASON = "no JSON object in the reply";
/** One slice, or one work order's shared fields (plan/orders.ts): the checked object, or why it is refused. */
export function readSlice(r: unknown, at: string, seen: Set<string>): Slice | string {
  if (!r || typeof r !== "object" || Array.isArray(r)) return `${at} is not an object`;
  const o = r as Record<string, unknown>;
  if (typeof o.id !== "string" || !ID_RE.test(o.id)) return `${at}: id must match ${ID_RE.source}`;
  if (seen.has(o.id)) return `duplicate slice id ${o.id}`;
  seen.add(o.id);
  if (typeof o.title !== "string" || !o.title.trim() || o.title.length > 200) return `${o.id}: title must be a non-empty string of at most 200 characters`;
  const acceptance = strList(o.acceptance, 20, true);
  if (!acceptance || acceptance.length === 0) return `${o.id}: acceptance must be a list holding at least one non-empty string`;
  const deps = o.depends_on === undefined ? [] : strList(o.depends_on, Infinity); // every id is checked by the caller: an unknown one is refused, never dropped
  if (!deps) return `${o.id}: depends_on must be a list of slice ids`;
  const files = o.files === undefined ? [] : strList(o.files, 50);
  if (!files) return `${o.id}: files must be a list of paths`;
  const listed = Array.isArray(o.files) ? new Set(o.files.filter((x): x is string => typeof x === "string").map(oneLine).filter((x) => x !== "")).size : 0;
  const dropped = listed - files.length;
  return { id: o.id, title: oneLine(o.title), acceptance, depends_on: [...new Set(deps)], files, ...(dropped > 0 ? { files_dropped: dropped } : {}) };
}
/** The dependency order that keeps the model's own order wherever it is valid: each step takes the first item whose dependencies are done, so a stack runs
 *  bottom to top before the next root. Whatever is left is on a cycle. Pure. */
export function graphOrder<T extends { id: string; depends_on: readonly string[] }>(items: readonly T[]): { ok: true; order: T[] } | { ok: false; cycle: string[] } {
  const order: T[] = [];
  const done = new Set<string>();
  let rest = [...items];
  while (rest.length) {
    const next = rest.find((s) => s.depends_on.every((d) => done.has(d)));
    if (!next) return { ok: false, cycle: rest.map((s) => s.id) };
    order.push(next);
    done.add(next.id);
    rest = rest.filter((s) => s !== next);
  }
  return { ok: true, order };
}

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
  /** A step beyond the code change (knowledge/change_order.ts), and the flag a flag step is about. */
  step?: OrderStep;
  flag?: string;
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
  /** Earlier orders and, when known, whether they supplied their output. */
  earlier?: readonly { id: string; repo: string; landed?: boolean }[];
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
  const step = o["step"], flag = str(o["flag"]);
  if (step !== undefined && step !== null && !isOrderStep(step)) return `${base.id}: step must be one of ${ORDER_STEPS.join(", ")}`;
  if (isOrderStep(step) && isPhase(phase)) return `${base.id}: an order has a "phase" or a "step", not both`;
  if (isFlagStep(step) && !flag) return `${base.id}: a flag step names the flag in "flag"`;
  const given = o["inputs"] === undefined || o["inputs"] === null ? [] : rows(o["inputs"]);
  if (!given) return `${base.id}: inputs must be a list of {"from","what"}`;
  const inputs = given.map((x): OrderInput => ({ from: str(x["from"]), what: str(x["what"]), ...(str(x["interface"]) ? { interface: str(x["interface"]) } : {}) }));
  if (inputs.some((x) => !x.from || !x.what)) return `${base.id}: each input names the order it comes from in "from" and what it is in "what"`;
  const hands = o["hands_over"] === undefined || o["hands_over"] === null ? [] : strList(o["hands_over"], Infinity, true);
  if (!hands) return `${base.id}: hands_over must be a list of what the order leaves for the orders after it`;
  return { ...base, lines: lines.map(lineId), ...(str(sup) ? { supersedes: str(sup) } : {}), ...(seals.length ? { seals } : {}), ...(repo && repo !== "." ? { repo } : {}), ...(needs.length ? { needs: [...new Set(needs)] } : {}), ...(isPhase(phase) ? { phase } : {}), ...(isOrderStep(step) ? { step, ...(isFlagStep(step) ? { flag } : {}) } : {}), inputs, hands_over: hands };
}
/** The rules a graph of orders has to meet, or the sentence for the first one it breaks: every named order is there, no cycle, every open goal line is in at
 *  least one order, and every hand-over between two repositories goes through an interface the technical plan names. Pure. */
export function graphProblem(orders: readonly WorkOrder[], ctx: RoundContext, technical: TechnicalPlan | null, dropped: readonly DroppedLine[] = []): string | null {
  const here = new Map(orders.map((o) => [o.id, o]));
  const earlier = new Map((ctx.earlier ?? []).map((e) => [e.id, e]));
  for (const o of orders) {
    for (const d of o.depends_on) if (!here.has(d) && !earlier.has(d)) return `${o.id} depends on unknown order ${d}`;
    for (const i of o.inputs ?? []) if (!here.has(i.from) && !earlier.has(i.from)) return `${o.id} takes an input from unknown order ${i.from}`;
    for (const d of [...o.depends_on, ...(o.inputs ?? []).map((i) => i.from)]) {
      if (!here.has(d) && earlier.get(d)?.landed === false) return `${o.id} needs earlier order ${d}, which did not land. Plan a replacement and depend on its new id`;
    }
  }
  const g = graphOrder(orders.map((o) => ({ id: o.id, depends_on: [...o.depends_on, ...(o.inputs ?? []).map((i) => i.from)].filter((d) => here.has(d)) })));
  if (!g.ok) return `dependency cycle among ${g.cycle.join(", ")}`;
  const carried = new Set(orders.flatMap((o) => o.lines ?? []).map((l) => l.toUpperCase()));
  const let_go = new Set(dropped.map((d) => d.line.toUpperCase()));
  const left = (ctx.open ?? []).filter((l) => !carried.has(l) && !let_go.has(l));
  if (left.length) return `goal line${left.length === 1 ? "" : "s"} ${left.join(", ")} ${left.length === 1 ? "is" : "are"} in no order: every open line needs at least one order that shows it, or a proposed drop with a reason`;
  const named = technical?.interfaces ?? [];
  const joins = (a: string, b: string, name?: string): boolean => named.some((x) => (name === undefined || x.name === name) && x.between.includes(a) && x.between.includes(b));
  const repoOf = (id: string): string => (here.has(id) ? here.get(id)?.repo : earlier.get(id)?.repo) ?? ".";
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
  const linked = orders.map((o) => ({ ...o, depends_on: [...new Set([...o.depends_on, ...(o.inputs ?? []).map((i) => i.from)])] }));
  const g = graphOrder(linked.map((order) => ({ order, id: order.id, depends_on: order.depends_on.filter((d) => seen.has(d)) })));
  return { ok: true, orders: g.ok ? g.order.map((x) => x.order) : linked, dropped, ...extras };
}

// ---------- work no goal line asks for ----------
export interface UntracedOrder { id: string; files: string[]; say: string }
/** The orders whose files trace to no goal line: none of the lines they name is one of the goal's. A flag for the person reading the plan; the
 *  order stays in the graph and runs as planned. What other orders take from it, and the old-behaviour tests it seals, are said with it. Pure. */
export function untracedOrders(orders: readonly (Pick<WorkOrder, "id" | "lines" | "files" | "depends_on" | "seals" | "inputs">)[], known: readonly string[]): UntracedOrder[] {
  const goal = new Set(known.map((l) => l.toUpperCase()));
  return orders.filter((o) => !(o.lines ?? []).some((l) => goal.has(l.toUpperCase()))).map((o) => {
    const users = orders.filter((x) => x.id !== o.id && (x.depends_on.includes(o.id) || (x.inputs ?? []).some((i) => i.from === o.id))).map((x) => x.id);
    const why = [users.length ? `${users.join(", ")} build${users.length === 1 ? "s" : ""} on it` : "", o.seals?.length ? "it writes old-behaviour tests" : ""].filter(Boolean).join("; ");
    return { id: o.id, files: [...o.files], say: `flagged: order ${o.id} traces to no goal line (files: ${o.files.join(", ") || "none listed"}${why ? `; ${why}` : ""}). It stays in the plan.` };
  });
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
export interface WorkspaceRepo { name: string; dir: string; after: string[]; id?: string }
const real = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
/** Use one checked configuration for discovery, ordering and the closing command. A digest pins the file, host and real checkouts on resume. */
export interface Workspace {
  name: string; home: string; after: string[]; repos: WorkspaceRepo[]; missing: string[]; outside: string[];
  config: Declared; source: WorkspaceSource; revision: string;
}
export function workspaceOf(repoDir: string, env: NodeJS.ProcessEnv = process.env, selected?: string, read?: WorkspaceConfig): Workspace | null {
  if (!workspaceEnabled(env)) return null;
  const cfg = read ?? loadWorkspaces(undefined, repoDir, null);
  if (cfg.errors.length) throw new Error(cfg.errors.join("; "));
  if (!cfg.source) return null;
  const here = real(repoDir), host = ghHost(env), slug = slugOnHost(readOriginUrl(here), env)?.toLowerCase();
  const found: Workspace[] = [];
  for (const [name, config] of Object.entries(cfg.workspaces)) {
    if (selected !== undefined && name !== selected) continue;
    const entries = orderRepos(config);
    const matches = entries.filter((e) => real(checkoutOf(e)) === here || (!e.path && slug === e.repo.toLowerCase()));
    if (!matches.length) continue;
    if (matches.length !== 1) throw new Error(`workspace ${name}: more than one member names the current checkout`);
    const home = matches[0]!;
    const names = new Map<string, string>();
    for (const e of entries) {
      const short = e.repo.split("/")[1]!;
      // Keep short names from old records only when they are unambiguous. "home" also names the contract step of the root.
      const unique = entries.filter((r) => r.repo.split("/")[1]!.toLowerCase() === short.toLowerCase()).length === 1;
      const key = unique && short !== "home" && !Object.hasOwn(Object.prototype, short) && REPO_NAME_RE.test(short) ? short : e.repo;
      if (!REPO_NAME_RE.test(key)) throw new Error(`workspace ${name}: ${e.repo} cannot be used as a work order name`);
      names.set(e.repo, e === home ? "." : key);
    }
    const byId = (id: string): string => names.get(id)!;
    const repos: WorkspaceRepo[] = [], outside: string[] = [], missing: string[] = [], roots = new Set<string>();
    const hash = createHash("sha256").update(JSON.stringify([cfg.source, host, name, home.repo]));
    for (const e of entries) {
      const dir = e === home ? here : real(checkoutOf(e));
      if (roots.has(dir)) throw new Error(`workspace ${name}: more than one member uses ${dir}`);
      roots.add(dir);
      hash.update(JSON.stringify([e.repo, dir]));
      if (!existsSync(join(dir, ".git"))) { missing.push(e.repo); continue; }
      if (e !== home && !workspaceRootOk(here, dir, env)) { outside.push(`${e.repo} (${dir})`); continue; }
      const origin = readOriginUrl(dir), who = slugOnHost(origin, env);
      if ((who && who.toLowerCase() !== e.repo.toLowerCase()) || (!who && origin && /^(?:https?:\/\/|ssh:\/\/|git@)/i.test(origin)))
        throw new Error(`workspace ${name}: the origin at ${dir} does not match ${host}/${e.repo}`);
      hash.update(JSON.stringify([origin, byId(e.repo)]));
      if (e !== home) repos.push({ id: e.repo, name: byId(e.repo), dir, after: (e.after ?? []).map(byId) });
    }
    found.push({ name, config, source: cfg.source, revision: hash.digest("hex"), home: home.repo, after: (home.after ?? []).map(byId), repos, outside, missing });
  }
  if (found.length > 1) throw new Error("this checkout belongs to several workspaces. Choose one with --workspace NAME");
  return found[0] ?? null;
}
/** Both an unambiguous shorthand and owner/name become the same order key, including in cross-repository obligations. */
export function workspaceOrders(ws: Workspace, orders: readonly WorkOrder[]): WorkOrder[] {
  const names = new Map<string, string>([[".", "."], [ws.home.toLowerCase(), "."]]);
  for (const r of ws.repos) {
    names.set(r.name.toLowerCase(), r.name);
    if (r.id) names.set(r.id.toLowerCase(), r.name);
  }
  const key = (v: string): string => {
    const k = names.get(v.toLowerCase());
    if (k === undefined) throw new Error(`workspace ${ws.name}: "${v}" is not an unambiguous member with a checkout. Use an owner/name listed in the workspace`);
    return k;
  };
  return withWorkspaceOrder(orders.map((o) => ({ ...o, ...(o.repo ? { repo: key(o.repo) } : {}), ...(o.needs ? { needs: [...new Set(o.needs.map(key))] } : {}) })), ws.repos, ws.after);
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
