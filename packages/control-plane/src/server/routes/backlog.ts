// The sorted backlog of a repository: one press reads every open issue, sorts it, and keeps the sort. It starts nothing and posts nothing.
// New file: no route owns the sorted backlog.
import { randomBytes } from "node:crypto";
import { sortBacklog, type Group, type SweepItem } from "../../../../../loki-ts/src/features/backlog_sweep.ts";
import { traceOfAct } from "../../../../../loki-ts/src/trace/ids.ts";
import { ownerOrg } from "../../db/tenancy.ts";
import { audit } from "../audit.ts";
import { currentActor } from "../auth.ts";
import { defaultGh, resolveRepo, type GhRunner } from "../repos.ts";
import { stoppedFor } from "../stopper.ts";
import { expectedFor } from "./expected.ts";
import type { RouteCtx } from "./index.ts";
import { normRepo } from "./queue.ts";
import { switchOn } from "./switches.ts";

const GROUPS: readonly [Group, string][] = [["ready", "Ready"], ["ask", "Needs one answer"], ["split", "Too big for one run"], ["same", "Same as another"], ["not", "Not for an agent"]];
const MEMBERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const JQ = '{n: length, items: [.[] | select(.pull_request | not) | {number, title, body: ((.body // "")[0:20000]), labels: [.labels[].name], by: .author_association}]}';
type Read = { n: number; items: { number: number; title: string; body: string; labels: string[]; by: string }[] };
type Row = { issue: string; title: string; grp: string; reason: string; question: string | null; same_as: string | null; expected: string | null; at: string };

/** Every open issue with its author's standing, a page of 100 at a time; null when the code host could not be read. */
async function openIssues(gh: GhRunner, ownerName: string): Promise<SweepItem[] | null> {
  const all: SweepItem[] = [];
  for (let page = 1; ; page++) {
    const r = await gh(["api", `repos/${ownerName}/issues?state=open&per_page=100&page=${page}`, "--jq", JQ]);
    if (r.code !== 0) return null;
    let read: Read;
    try { read = JSON.parse(r.stdout) as Read; if (!Array.isArray(read.items)) return null; } catch { return null; }
    all.push(...read.items.map((i) => ({ issue: String(i.number), title: String(i.title).slice(0, 300), body: String(i.body), labels: i.labels.map(String), by_member: MEMBERS.has(i.by) })));
    if (read.n < 100) return all;
  }
}

export function mount(ctx: RouteCtx): void {
  const { app, db } = ctx;
  const sqlite = db.$client;
  const gh = ctx.ghImpl ?? defaultGh;
  const orgOfCaller = (): string => {
    const a = currentActor();
    if (a && a.kind !== "owner") return a.orgId;
    return (sqlite.query("select id from orgs where owner = 1 limit 1").get() as { id: string } | null)?.id ?? "";
  };
  const answer = (org: string, repo: string) => {
    const rows = sqlite.query("select issue, title, grp, reason, question, same_as, expected, at from backlog_sort where org_id = ? and repo = ?").all(org, repo) as Row[];
    rows.sort((a, b) => Number(a.issue) - Number(b.issue));
    const groups = GROUPS.map(([grp, name]) => ({
      grp, name,
      rows: rows.filter((r) => r.grp === grp).map((r) => ({ issue: r.issue, title: r.title, reason: r.reason, question: r.question, same_as: r.same_as, expected: r.expected ? JSON.parse(r.expected) as unknown : null })),
    })).filter((g) => g.rows.length > 0);
    const on = switchOn(sqlite, org, "backlog");
    const a = currentActor();
    const sort = on && org === (ownerOrg(db) ?? "") && (!a || a.kind === "owner" || (a.kind !== "service" && a.scopes.includes("org:admin")));
    const say = rows.length > 0 ? `${rows.length} open issue${rows.length === 1 ? "" : "s"} sorted: ${groups.map((g) => `${g.rows.length} ${g.name.toLowerCase()}`).join(", ")}.`
      : on ? "The open issues of this repository have not been sorted." : "Sorting the backlog is off. An administrator turns it on in Settings.";
    return { repo, groups, sorted_at: rows[0]?.at ?? null, on, say, can: { sort } };
  };
  const nameOf = (given: string): string => normRepo(resolveRepo(db, given)?.ownerName ?? given);

  app.get("/v1/backlog", (c) => {
    const given = c.req.query("repo") ?? "";
    if (!given) return c.json({ error: "repo is owner/name", code: "bad_repo" }, 400);
    const a = currentActor();
    const repo = nameOf(given);
    if (a && a.kind !== "owner" && a.repos !== null && !a.repos.includes(repo)) return c.json({ error: "There is no such repository.", code: "not_found" }, 404);
    return c.json(answer(orgOfCaller(), repo));
  });

  app.post("/v1/backlog/sort", async (c) => {
    const org = orgOfCaller();
    if (!switchOn(sqlite, org, "backlog")) return c.json({ error: "Sorting the backlog is off.", code: "off" }, 404);
    if (org !== (ownerOrg(db) ?? "")) return c.json({ error: "Only the organisation that runs this Hub can sort a backlog.", code: "owner_only" }, 403);
    if (currentActor()?.kind === "service") return c.json({ error: "A person does this.", code: "person_only" }, 403);
    if (stoppedFor(sqlite, { org })) return c.json({ error: "Everything is stopped.", code: "stopped" }, 409);
    const body = await c.req.json().catch(() => null) as { repo?: unknown } | null;
    const known = typeof body?.repo === "string" ? resolveRepo(db, body.repo) : null;
    if (!known?.ownerName) return c.json({ error: "repo is owner/name of a repository Loki has run on, on the code host", code: "bad_repo" }, 400);
    const repo = normRepo(known.ownerName), sweep = randomBytes(8).toString("hex");
    const detail = JSON.stringify({ work: null, run: null, trace_id: traceOfAct(null, `backlog.sort:${sweep}`) });
    const record = (result: string): void => void audit(db, { kind: "backlog.sort", target: repo, result, detail, org: org || undefined });
    record("intent");
    const items = await openIssues(gh, known.ownerName);
    if (!items) {
      record("failed");
      return c.json({ error: "The code host could not be read, so the last sort is kept.", code: "host_unread" }, 502);
    }
    const at = new Date().toISOString();
    const text = new Map(items.map((i) => [i.issue, `${i.title}\n\n${i.body}`]));
    const rows = sortBacklog(items).map((s) => ({ ...s, expected: s.grp === "ready" ? JSON.stringify(expectedFor(db, org, known.ownerName, text.get(s.issue)!)) : null }));
    sqlite.transaction(() => {
      sqlite.query("delete from backlog_sort where org_id = ? and repo = ?").run(org, repo);
      const put = sqlite.query("insert into backlog_sort (org_id, repo, issue, title, grp, reason, question, same_as, expected, sweep_id, at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of rows) put.run(org, repo, r.issue, r.title, r.grp, r.reason, r.question, r.same_as, r.expected, sweep, at);
    })();
    record("ok");
    const made = answer(org, repo);
    return c.json(items.length === 0 ? { ...made, say: "There are no open issues to sort." } : made);
  });
}
