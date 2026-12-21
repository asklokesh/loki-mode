// The one document store: the pages of a Confluence space, each with the space's readers and its own and its parents' limits. Confluence was chosen because
// it shares the site, the account and the token of the Jira intake, so a team that has one needs no new setting for the other.
import type { FetchFn } from "../features/tracker_intake.ts";
import { atlassian, iso, list, MAX_PAGES, obj, text, type Obj, type Reading } from "./connectors.ts";
import { PUBLIC, type ItemIn } from "./store.ts";

export const CONFLUENCE = /^confluence:(~?[A-Za-z0-9][\w.-]*)$/;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " " };
const character = (e: string): string => {
  const n = Number(e[1]?.toLowerCase() === "x" ? `0${e.slice(1)}` : e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
};
/** A page's stored form as text. Inline code keeps its backticks, so the drift report can tell code from prose. */
export function storageToText(html: string): string {
  return html
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c: string) => c.replace(/&/g, "&amp;").replace(/</g, "&lt;"))
    .replace(/<\/?code>/g, "`")
    .replace(/<(br|\/p|\/li|\/h\d|\/tr|\/ac:plain-text-body)\b[^>]*>/g, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e: string) => (e.startsWith("#") ? character(e) : ENTITIES[e.toLowerCase()] ?? m))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function readConfluence(place: string, f: FetchFn, env: NodeJS.ProcessEnv): Promise<Reading> {
  const space = CONFLUENCE.exec(place)?.[1];
  if (!space) throw new Error(`${place} is not confluence:SPACE`);
  const site = atlassian(f, env);
  const user = await site.need("/wiki/rest/api/user/current", "Confluence");
  const me = `confluence:${text(user.accountId)}`;
  const groups = await site.get(`/wiki/rest/api/user/memberof?accountId=${encodeURIComponent(text(user.accountId))}&limit=200`);
  const mine = [me, ...(groups.ok ? list(groups.body.results).map((g) => `confluence-group:${text(g.name)}`) : [])];
  const about = await site.need(`/wiki/rest/api/space/${encodeURIComponent(space)}?expand=permissions`, `Confluence space ${space}`);
  const named = (users: unknown, grps: unknown): string[] => [
    ...list(obj(users).results).map((u) => `confluence:${text(u.accountId)}`),
    ...list(obj(grps).results).map((g) => `confluence-group:${text(g.name)}`),
  ];
  const reads = list(about.permissions).filter((p) => obj(p.operation).operation === "read" && obj(p.operation).targetType === "space");
  const readers = new Set([me, ...reads.flatMap((p) => named(obj(p.subjects).user, obj(p.subjects).group))]);
  if (reads.some((p) => p.anonymousAccess === true)) readers.add(PUBLIC);
  const pages: Obj[] = [];
  for (let start = 0; start < MAX_PAGES * 50; start += 50) {
    const cql = encodeURIComponent(`space = "${space}" and type = page`);
    const expand = "body.storage,version,ancestors,restrictions.read.restrictions.user,restrictions.read.restrictions.group";
    const rows = list((await site.need(`/wiki/rest/api/content/search?cql=${cql}&expand=${expand}&limit=50&start=${start}`, `Confluence space ${space}`)).results);
    pages.push(...rows);
    if (rows.length < 50) break;
  }
  const own = new Map(pages.map((p) => {
    const r = obj(obj(p.restrictions).read).restrictions;
    // no word on a page's limits is not the same as no limits
    return [text(p.id), r === undefined ? [me] : named(obj(r).user, obj(r).group)];
  }));
  const items = pages.map((p): ItemIn => {
    // a page is read by someone who passes its own limits and those of every page above it; one above that was not listed cannot be judged, so only this account
    const above = list(p.ancestors).map((a) => own.get(text(a.id)));
    const limits = [own.get(text(p.id))!, ...above.map((l) => l ?? [me])].filter((l) => l.length > 0);
    return {
      id: `page-${text(p.id)}`, kind: "document", title: text(p.title), body: storageToText(text(obj(obj(p.body).storage).value)), url: `${site.base}/wiki${text(obj(p._links).webui)}`, at: iso(obj(p.version).when),
      ...(limits.length > 0 ? { readers: limits } : {}),
    };
  });
  return { readers: [...readers], items, mine, commit: null, note: null };
}
