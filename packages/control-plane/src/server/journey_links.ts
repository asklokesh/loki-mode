// New file: routes/ship.ts serves the journeys and their checks; no module serves the links from a journey to what serves it.
// GET and POST /v1/journey-links, and the findings the three journey measures count. The reading and the writing are ship/journeys.ts.
import type { Facts, JourneyFact } from "../../../../loki-ts/src/measures/types.ts";
import { journeyLinks, JOURNEYS_FILE, stateJourneyLink, type JourneyLinksState } from "../../../../loki-ts/src/ship/journeys.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tenantOf } from "../db/tenancy.ts";
import { currentActor } from "./actor.ts";
import { audit } from "./audit.ts";
import type { RouteCtx } from "./routes/index.ts";
import { sameOrigin } from "./routes/session_control.ts";
import { deliveryRole, repositories, signsAs, slugDir } from "./routes/ship.ts";

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/** The caller's organisation owns the repository and the sign-in is not held to other repositories. */
function mayRead(ctx: RouteCtx, repo: string): boolean {
  const a = currentActor();
  if (!a || a.kind === "owner") return true;
  if (!a.orgId || tenantOf(ctx.db, repo) !== a.orgId) return false;
  return a.repos === null || a.repos.includes(repo.toLowerCase());
}

/** The covered files of a journey are part of its customer examples, which only an administrator reads (journeysFor, routes/ship.ts). A row left out is left out
 *  of the findings and the count too. can: the POST is the owner's (auth.ts), so nobody else is offered it. */
export function linksFor(v: JourneyLinksState, may: { act: boolean; admin: boolean }, owner: boolean): JourneyLinksState & { can: ("state")[] } {
  const hidden = may.admin && may.act ? () => false : (id: string): boolean => id.startsWith("d:person:") && id.includes(":depends_on:artifact:");
  // a row that corrects a hidden one names the same file, and so does the next correction of it
  const out = new Set(v.links.filter((l) => hidden(l.id)).map((l) => l.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const l of v.links) if (!out.has(l.id) && l.corrects !== null && (out.has(l.corrects) || hidden(l.corrects))) { out.add(l.id); grew = true; }
  }
  const links = v.links.filter((l) => !out.has(l.id)), stale = v.stale.filter((id) => !out.has(id) && !hidden(id));
  // a stale finding is named after its link, and a hidden link's name carries the file
  const findings = v.findings.filter((f) => ![...out].some((id) => f.id === `${v.repo}:stale_link:${f.journey}:${id}`));
  // the Hub's own count sentence covers every row; over fewer rows it is counted again, and never says nothing is linked when something is
  const say = links.length === v.links.length || !v.complete ? v.say : `Links shown to you: ${links.filter((l) => l.corrected_by === null && !l.withdrawn).length} standing, ${stale.length} stale.`;
  return { ...v, links, stale, findings, say, can: may.act && owner ? ["state"] : [] };
}

/** What the journey measures count, over the repositories this caller may read. undefined: not known, because no repository here has journeys or one could
 *  not be read in full. Never an empty list for either. journey_repos names what was read, so a narrower scope can tell zero from not known. */
export function journeyFacts(ctx: RouteCtx): Pick<Facts, "journey" | "journey_repos"> {
  const out: JourneyFact[] = [];
  const read: NonNullable<Facts["journey_repos"]> = [];
  try {
    const all = repositories(ctx.repoDir, null); // once: reading them again for each one costs their number squared
    const slugs = new Set(all.map((r) => r.key.slice(r.key.indexOf("/") + 1).toLowerCase()));
    for (const repo of slugs) {
      if (!REPO_NAME.test(repo) || !mayRead(ctx, repo)) continue;
      const at = slugDir(ctx, repo, all);
      if (!at || !existsSync(join(at.dir, JOURNEYS_FILE))) continue;
      const v = journeyLinks(at.dir);
      if (!v.complete) return {};
      const org = tenantOf(ctx.db, repo);
      read.push({ org, repo });
      for (const f of v.findings) out.push({ ...f, org, repo });
    }
  } catch {
    return {};
  }
  return read.length ? { journey: out, journey_repos: read } : {};
}

export function mount(ctx: RouteCtx): void {
  ctx.app.get("/v1/journey-links", (c) => {
    const repo = c.req.query("repo") ?? "";
    if (!REPO_NAME.test(repo)) return c.json({ error: "name the repository as owner/name", code: "repo_required" }, 400);
    if (!mayRead(ctx, repo)) return c.json({ error: "repository not found", code: "repo_not_found" }, 404);
    const at = slugDir(ctx, repo);
    if (!at) return c.json({ error: "No copy of this repository is on this machine, so its links are not available.", code: "repo_not_local" }, 409);
    // Loki's own copy holds no journeys, so there every link would read as gone without having been checked
    if (at.copy) return c.json({ error: "Only Loki's own copy of this repository is on this machine, so its links are not checked here.", code: "repo_not_local" }, 409);
    try {
      const a = currentActor();
      return c.json(linksFor(journeyLinks(at.dir), deliveryRole(), !a || a.kind === "owner"), 200, { "Cache-Control": "private, no-store" });
    } catch {
      return c.json({ error: "The links of this repository could not be read.", code: "unreadable" }, 409);
    }
  });
  ctx.app.post("/v1/journey-links", async (c) => {
    const b = ((await c.req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
    const str = (k: string): string => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
    const repo = REPO_NAME.test(str("repo")) ? str("repo") : "";
    const row = (result: "ok" | "refused", say: string, org?: string | null): void => { audit(ctx.db, { kind: "journey.link", target: repo || "-", result, org, detail: say }); };
    const no = (status: 400 | 403 | 404 | 409, code: string, say: string, org?: string | null): Response => {
      row("refused", say, org);
      return c.json({ ok: false, say, error: say, code }, status);
    };
    if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return no(400, "bad_content_type", "content-type must be application/json");
    if (!sameOrigin(c)) return no(403, "origin_not_allowed", "origin not allowed");
    const may = deliveryRole();
    if (!may.person) return no(403, "person_only", "only a person can do this; a run, an agent or a service cannot");
    if (!may.act) return no(403, "role_missing", "A person who may start work on this Hub can do this.");
    if (!repo) return no(400, "repo_required", "name the repository as owner/name");
    if (!mayRead(ctx, repo)) return no(404, "repo_not_found", "repository not found");
    const org = tenantOf(ctx.db, repo), at = slugDir(ctx, repo);
    if (!at || at.copy) return no(409, "repo_not_local", "This needs the repository's own folder on this machine.", org);
    const by = signsAs();
    if (by === null) return no(409, "name_unusable", "Your sign-in name cannot be written in the signed record, so nothing was done.", org);
    const corrects = str("corrects");
    // A row this caller is not shown cannot be named by them either.
    if (corrects && !may.admin && corrects.startsWith("d:person:") && corrects.includes(":depends_on:artifact:")) return no(403, "role_missing", "An administrator corrects that link.", org);
    const done = stateJourneyLink(at.dir, { journey: str("journey"), type: str("type"), id: str("id"), kind: str("kind"), corrects: corrects || null, withdrawn: b["withdrawn"] === true }, by);
    if (!done.ok) return no(409, "refused", done.say, org);
    row("ok", done.say, org);
    return c.json(done);
  });
}
