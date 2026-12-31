// The people and teams each repository names: CODEOWNERS, and on GitHub the collaborators and teams the signed-in account may list. Reads only: nobody is
// given access, no account is made and no source's readers change. A list that was refused or cut short is reported as such, never as an empty one.
import type { GhExec } from "../integrations/github.ts";
import { ghGet, GITHUB_REPO } from "./connect_github.ts";
import { MAX_PAGES, obj, PAGE, text, type Obj } from "./connectors.ts";
import { committedFiles, mapId, repoNode, type MapLink, type MapNode, type MapPart, type MapSource } from "./edges.ts";

export interface PeopleRepo {
  /** The name the map knows the repository by; every node and note carries it. */
  name: string;
  /** A checkout: CODEOWNERS is read from its last commit. */
  dir?: string;
  /** owner/repository on GitHub: collaborators and teams, and CODEOWNERS when there is no checkout. */
  github?: string;
}

const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const OWNER = /^[\w.:/@+-]{1,100}$/;
interface Line { line: number; owners: string[]; pattern: string }
type Answered = { ok: true; body: unknown } | { ok: false; status: number };
const why = (status: number): string =>
  status === 401 || status === 403 || status === 404 ? `refused (HTTP ${status})` : status ? `no answer (HTTP ${status})` : "no answer";

export async function discoverPeople(repos: readonly PeopleRepo[], gh: GhExec): Promise<MapPart> {
  const part: MapPart = { nodes: [], links: [], unread: [] };
  const nodes = new Map<string, MapNode>();
  const read = ghGet(gh);
  const get = async (path: string): Promise<Answered> => {
    try { return await read(path); } catch { return { ok: false, status: 0 }; }
  };

  for (const r of repos) {
    const repository = repoNode(r.name);
    nodes.set(repository.id, repository);
    const unread = (path: string | null, reason: string): void => { part.unread.push({ repo: r.name, path, why: reason }); };
    const member = (kind: "person" | "team", name: string, source: MapSource, detail: Record<string, string | null>): string => {
      const id = mapId(kind, r.name, name), seen = nodes.get(id);
      if (seen) seen.detail = { ...seen.detail, ...detail };
      else nodes.set(id, { id, kind, name, repo: r.name, source, detail });
      return id;
    };
    const link = (from: string, to: string, kind: MapLink["kind"], source: MapSource): void => { part.links.push({ from, to, kind, source }); };

    /** A line for the whole repository (the last one that matches, as the code host reads it) says who owns it; a line for some paths says who covers them. */
    const codeowners = (file: string, content: string, date: string | null): void => {
      let whole = null as Line | null;
      const scoped: Line[] = [];
      content.split("\n").forEach((raw, i) => {
        const [pattern, ...named] = raw.replace(/(^|\s)#.*/, "").trim().split(/\s+/);
        if (!pattern) return;
        const row = { line: i + 1, owners: named.filter((o) => o.includes("@") && OWNER.test(o)).map((o) => o.toLowerCase()), pattern };
        if (/^\/?\*{1,2}$/.test(pattern)) whole = row;
        else scoped.push(row);
      });
      const patterns = new Map<string, Set<string>>();
      for (const row of [...(whole ? [whole] : []), ...scoped]) {
        for (const owner of row.owners) {
          const kind = owner.startsWith("@") && owner.includes("/") ? "team" : "person";
          const named = patterns.get(owner) ?? new Set<string>();
          patterns.set(owner, named.add(row.pattern));
          const source: MapSource = { repo: r.name, path: file, line: row.line, date };
          const id = member(kind, owner, source, { codeowners: [...named].join(" ") });
          if (row === whole) link(repository.id, id, "owned_by", source);
          else link(id, repository.id, "covers", source);
        }
      }
    };

    if (r.dir !== undefined) {
      const files = committedFiles(r.dir);
      const file = CODEOWNERS.find((f) => files?.paths.includes(f));
      const content = file ? files!.read(file) : null;
      if (!files) unread("CODEOWNERS", "no readable commit in the checkout");
      else if (file && content === null) unread(file, "could not be read");
      else if (file) codeowners(file, content!, files.date);
    }

    if (r.github === undefined) continue;
    const slug = r.github;
    if (!GITHUB_REPO.test(slug)) { unread(null, `${slug} is not owner/repository`); continue; }
    const about = await get(`repos/${slug}`);
    if (!about.ok) { unread(`repos/${slug}`, why(about.status)); continue; }

    if (r.dir === undefined) {
      // the repository was just read, so a 404 here is a file that is not there
      for (const file of CODEOWNERS) {
        const found = await get(`repos/${slug}/contents/${file}`);
        if (!found.ok && found.status === 404) continue;
        if (!found.ok) unread(file, why(found.status));
        else if (obj(found.body).encoding !== "base64") unread(file, "could not be read");
        else codeowners(file, Buffer.from(text(obj(found.body).content), "base64").toString("utf8"), null);
        break;
      }
    }

    const every = async (path: string, row: (o: Obj, source: MapSource) => boolean): Promise<void> => {
      const [endpoint] = path.split("?");
      const source: MapSource = { repo: r.name, path: endpoint!, line: 0, date: null };
      let listed = 0, unnamed = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const got = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
        if (!got.ok || !Array.isArray(got.body)) {
          const reason = got.ok ? "the answer was not a list" : why(got.status);
          unread(endpoint!, page === 1 ? reason : `incomplete: ${listed} listed, then page ${page}: ${reason}`);
          break;
        }
        for (const o of got.body) if (!row(obj(o), source)) unnamed = true;
        listed += got.body.length;
        if (got.body.length < PAGE) break;
        if (page === MAX_PAGES) unread(endpoint!, `incomplete: stopped after ${listed}`);
      }
      if (unnamed) unread(endpoint!, "incomplete: an entry had no name");
    };

    await every(`repos/${slug}/collaborators?affiliation=all`, (o, source) => {
      const login = text(o.login).toLowerCase();
      if (!login) return false;
      const rights = obj(o.permissions);
      const access = text(o.role_name) || ["admin", "maintain", "push", "triage", "pull"].find((p) => rights[p] === true) || null;
      link(member("person", `@${login}`, source, { access }), repository.id, "covers", source);
      return true;
    });
    const owner = obj(obj(about.body).owner);
    if (owner.type === "User") continue; // a personal repository has no teams
    await every(`repos/${slug}/teams`, (o, source) => {
      const team = text(o.slug).toLowerCase();
      if (!team) return false;
      const org = slug.slice(0, slug.indexOf("/")).toLowerCase();
      link(member("team", `@${org}/${team}`, source, { access: text(o.permission) || null }), repository.id, "covers", source);
      return true;
    });
  }
  part.nodes = [...nodes.values()];
  return part;
}
