// The tracker: the tickets and comments of one Jira project or Linear team, with who can read them. Jira's per-ticket security level and a restricted
// comment narrow an item; neither is ever widened. The settings are the ones the ticket intake uses (features/tracker_intake.ts).
import { adfToText, parseTrackerProject, validItemKey, type FetchFn } from "../features/tracker_intake.ts";
import { atlassian, iso, list, MAX_PAGES, NoAccess, obj, PAGE, text, type Obj, type Reading, type Site } from "./connectors.ts";
import type { ItemIn, Readers } from "./store.ts";

export async function readTracker(place: string, f: FetchFn, env: NodeJS.ProcessEnv): Promise<Reading> {
  const p = parseTrackerProject(place, env);
  if (!p) throw new Error(`${place} is not jira:PROJECT or linear:TEAM`);
  return p.source === "jira" ? readJira(p, atlassian(f, env)) : readLinear(p, f, env);
}

async function readJira(p: NonNullable<ReturnType<typeof parseTrackerProject>>, site: Site): Promise<Reading> {
  const me = `jira:${text((await site.need("/rest/api/3/myself", "Jira")).accountId)}`;
  /** Everyone Jira says can browse this, or null when it does not let this account ask. */
  const browsers = async (what: string): Promise<string[] | null> => {
    const out: string[] = [];
    for (let start = 0; start < MAX_PAGES * PAGE; start += PAGE) {
      const r = await site.get(`/rest/api/3/user/permission/search?permissions=BROWSE_PROJECTS&${what}&startAt=${start}&maxResults=${PAGE}`);
      if (!r.ok) return null;
      const rows = list(r.body.values);
      out.push(...rows.map((u) => `jira:${text(u.accountId)}`));
      if (rows.length < PAGE) break;
    }
    return out;
  };
  const all = await browsers(`projectKey=${encodeURIComponent(p.project)}`);
  const items: ItemIn[] = [];
  const cut: string[] = [];
  let cutRestricted = 0; // the note is read by everyone who can read the source, so a restricted ticket is only counted
  let page: string | undefined;
  for (let n = 0; n < MAX_PAGES; n++) {
    const jql = encodeURIComponent(`project = "${p.project}" ORDER BY key ASC`);
    const j = await site.need(`/rest/api/3/search/jql?jql=${jql}&fields=summary,description,updated,status,security,comment&maxResults=${PAGE}${page ? `&nextPageToken=${encodeURIComponent(page)}` : ""}`, `Jira project ${p.project}`);
    for (const it of list(j.issues)) {
      const key = text(it.key);
      if (!validItemKey(p, key)) throw new Error(`Jira returned an unexpected issue key listing ${p.project}`);
      const fields = obj(it.fields);
      const guarded = fields.security !== undefined && fields.security !== null;
      const readers: Readers | undefined = guarded ? [(await browsers(`issueKey=${encodeURIComponent(key)}`)) ?? [me]] : undefined;
      const url = `${site.base}/browse/${key}`;
      items.push({ id: key, kind: "ticket", title: `${key} ${text(fields.summary)}`, body: `${text(obj(fields.status).name)}. ${adfToText(fields.description)}`, url, at: iso(fields.updated), ...(readers ? { readers } : {}) });
      if (Number(obj(fields.comment).total) > list(obj(fields.comment).comments).length) {
        if (guarded) cutRestricted++;
        else cut.push(key);
      }
      for (const c of list(obj(fields.comment).comments)) {
        const only: Readers | undefined = c.visibility ? [[me]] : readers;
        items.push({ id: `${key}-comment-${text(c.id)}`, kind: "ticket_comment", title: `Comment on ${key} ${text(fields.summary)}`, body: adfToText(c.body), url, at: iso(c.updated ?? c.created), ...(only ? { readers: only } : {}) });
      }
    }
    page = j.isLast === true ? undefined : text(j.nextPageToken) || undefined;
    if (!page) break;
  }
  return { readers: [...new Set([me, ...(all ?? [])])], items, mine: [me], commit: null, note: [all === null ? "Jira does not let this account list who else can browse the project, so only this account can read it here" : null, cutNote(cut, cutRestricted)].filter(Boolean).join(". ") || null };
}

/** What was not read is said. */
function cutNote(cut: readonly string[], restricted = 0): string | null {
  const on = [...cut.slice(0, 10), ...(cut.length > 10 ? [`${cut.length - 10} more`] : []), ...(restricted ? [`${restricted} restricted ticket${restricted === 1 ? "" : "s"}`] : [])];
  if (on.length === 0) return null;
  return `not every comment was read on ${on.length > 1 ? `${on.slice(0, -1).join(", ")} and ${on.at(-1)}` : on[0]}`;
}

async function readLinear(p: NonNullable<ReturnType<typeof parseTrackerProject>>, f: FetchFn, env: NodeJS.ProcessEnv): Promise<Reading> {
  const key = env["LINEAR_API_KEY"];
  if (!key) throw new Error("LINEAR_API_KEY is not set");
  const ask = async (query: string, variables: Obj): Promise<Obj> => {
    const r = await f(env["LOKI_LINEAR_URL"] || "https://api.linear.app/graphql", { method: "POST", headers: { Authorization: key, "Content-Type": "application/json" }, body: JSON.stringify({ query, variables }) });
    if (r.status === 401 || r.status === 403) throw new NoAccess(`Linear refused this key (HTTP ${r.status})`);
    if (!r.ok) throw new Error(`Linear did not answer (HTTP ${r.status})`);
    const body = obj(await r.json());
    const wrong = list(body.errors)[0];
    if (wrong) throw new Error(`Linear did not answer: ${text(wrong.message).slice(0, 200)}`); // it answers HTTP 200 with errors; read as empty, the team's tickets would be removed
    return obj(body.data);
  };
  const about = await ask("query($team: String!) { viewer { id } organization { users(first: 250) { nodes { id active guest } } } teams(filter: { key: { eq: $team } }) { nodes { id private members(first: 250) { nodes { id } } } } }", { team: p.project });
  const me = `linear:${text(obj(about.viewer).id)}`;
  const team = list(obj(about.teams).nodes)[0];
  if (!team) throw new NoAccess(`Linear has no team ${p.project} this key can read`);
  const people = team.private === false
    ? list(obj(obj(about.organization).users).nodes).filter((u) => u.active === true && u.guest !== true)
    : list(obj(team.members).nodes);
  const items: ItemIn[] = [];
  const cut: string[] = [];
  let after: string | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const got: Obj = obj((await ask("query($team: String!, $after: String) { issues(filter: { team: { key: { eq: $team } } }, first: 50, after: $after) { nodes { identifier title description url updatedAt state { name } comments(first: 100) { nodes { id body updatedAt url } pageInfo { hasNextPage } } } pageInfo { hasNextPage endCursor } } }", { team: p.project, after })).issues);
    for (const it of list(got.nodes)) {
      const id = text(it.identifier);
      if (!validItemKey(p, id)) throw new Error(`Linear returned an unexpected identifier listing ${p.project}`);
      items.push({ id, kind: "ticket", title: `${id} ${text(it.title)}`, body: `${text(obj(it.state).name)}. ${text(it.description)}`, url: text(it.url), at: iso(it.updatedAt) });
      if (obj(obj(it.comments).pageInfo).hasNextPage === true) cut.push(id);
      for (const c of list(obj(it.comments).nodes)) items.push({ id: `${id}-comment-${text(c.id)}`, kind: "ticket_comment", title: `Comment on ${id} ${text(it.title)}`, body: text(c.body), url: text(c.url) || text(it.url), at: iso(c.updatedAt) });
    }
    const info = obj(got.pageInfo);
    after = info.hasNextPage === true ? text(info.endCursor) || null : null;
    if (!after) break;
  }
  return { readers: [...new Set([me, ...people.map((u) => `linear:${text(u.id)}`)])], items, mine: [me], commit: null, note: cutNote(cut) };
}
