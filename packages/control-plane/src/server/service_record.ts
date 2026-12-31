// The service record: for each deploy target, who owns it, what it may cost and what it costs now, its availability target, its recovery plan and its
// review date, from the repository's own policy file. serviceReviewNeeds gives the Needs you card for a review that is due. Nothing here writes anywhere.
// New file: routes/service.ts is the Hub's own service and no module answers for the services an organisation runs.
import { redactSecrets } from "../../../../loki-ts/src/util/redact.ts";
import { productionPolicy, serviceReading, type ServiceReading, type ServiceSpec, type TargetSpec } from "../../../../loki-ts/src/ship/targets.ts";
import { tenantOf } from "../db/tenancy.ts";
import type { Db } from "../db/migrate.ts";
import type { Actor } from "./actor.ts";
import type { Need } from "./routes/needs.ts";

export interface CostReading {
  /** not_read: a source is named and gave no number. The value is then unknown, never zero. */
  state: "read" | "not_read" | "no_source";
  value: number | null;
  at: string | null;
  source: string | null;
}
export interface ServiceRow extends ServiceReading {
  repo: string;
  service: string;
  availability_target: number | null;
  budget: { amount: number; currency: string; period: string | null; cost: CostReading; over: boolean | null } | null;
}
export interface ServiceRecordAnswer { services: ServiceRow[]; /** repositories whose policy file could not be read: their services are unknown */ unread: string[] }

type Repo = { key: string; dir: string };

/** The repositories this reader may see: the owner of this machine sees all; a signed-in reader only those of their own organisation and grants. */
export function reposSeen<R extends Repo>(db: Db, repos: readonly R[], reader: Actor | null): R[] {
  if (!reader || reader.kind === "owner") return [...repos];
  return repos.filter((r) => {
    if (!r.key.startsWith("github.com/")) return false;
    const slug = r.key.slice(r.key.indexOf("/") + 1).toLowerCase();
    return tenantOf(db, slug) === reader.orgId && (reader.repos?.includes(slug) ?? true);
  });
}

function targetsOf(dir: string): TargetSpec[] | null {
  try { return productionPolicy(dir).targets; } catch { return null; }
}

/** The address without its query, which may hold a key. */
const shown = (url: string): string => {
  try { const u = new URL(url); return redactSecrets(`${u.origin}${u.pathname}`); } catch { return "an address that cannot be read"; }
};

/** One plain GET of the cost source, with no credential. A dot in the field goes deeper. */
async function readCost(budget: NonNullable<ServiceSpec["budget"]>): Promise<CostReading> {
  if (!budget.url || !budget.field) return { state: "no_source", value: null, at: null, source: null };
  const source = shown(budget.url), unread: CostReading = { state: "not_read", value: null, at: new Date().toISOString(), source };
  try {
    const r = await fetch(budget.url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return unread;
    let v: unknown = await r.json();
    for (const k of budget.field.split(".")) v = (v as Record<string, unknown> | null)?.[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? { ...unread, state: "read", value: v } : unread;
  } catch {
    return unread;
  }
}

/** The record of every target of the given repositories. The caller passes only the repositories its reader may see (reposSeen). */
export async function serviceRecord(repos: readonly Repo[]): Promise<ServiceRecordAnswer> {
  const unread: string[] = [], rows: Promise<ServiceRow>[] = [];
  for (const { key, dir } of repos) {
    const targets = targetsOf(dir);
    if (!targets) { unread.push(key); continue; }
    for (const t of targets) {
      rows.push((async (): Promise<ServiceRow> => {
        const b = t.service?.budget;
        const cost = b ? await readCost(b) : null;
        return {
          ...serviceReading(t), repo: key, service: t.name, availability_target: t.availability?.target ?? null,
          budget: b && cost ? { amount: b.amount, currency: b.currency, period: b.period ?? null, cost, over: cost.value === null ? null : cost.value > b.amount } : null,
        };
      })());
    }
  }
  return { services: await Promise.all(rows), unread };
}

/** One card for each service whose review date has come, or is written and cannot be read. It stays until the date in the policy file moves on. */
export function serviceReviewNeeds(repos: readonly Repo[], now: number = Date.now()): Need[] {
  return repos.flatMap(({ key, dir }) => (targetsOf(dir) ?? []).flatMap((t): Need[] => {
    const v = serviceReading(t, now);
    if (v.review !== "due" && v.review !== "unreadable") return [];
    const repo = key.split("/").slice(1).join("/"), at = v.review === "due" ? v.review_at : null;
    const who = v.owner ? `Its owner is ${v.owner}.` : "It has no named owner.";
    return [{
      id: `service:${key}:${t.name}:review`, kind: "hold", title: `Review the service ${t.name}`, repo, at, link: "#live",
      why: `${v.review === "due" ? `Its review was due on ${v.review_at}.` : `Its review date, ${v.review_at}, is not a date.`} ${who} Decide, then set the next review_at of this target in .loki/policies.json.`,
      run: null, question: null, items: [], pr_url: null, goal: null, lines: null, odd: null, steps: [], app: null, risk: null,
      actions: [{ id: "open", label: "Open Live", primary: true, method: "LINK", path: "#live", body: null, ask: [], confirm: null, instead: null }],
    }];
  }));
}
