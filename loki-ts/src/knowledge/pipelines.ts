/** CI and deploy pipelines of each repository, read from the committed files. Nothing is run, followed or evaluated: what needs that is listed as unread. */
import { redactSecrets } from "../util/redact.ts";
import { committedFiles, mapId, repoNode, type MapPart, type RepoRef } from "./edges.ts";

type System = "github-actions" | "gitlab-ci" | "jenkins" | "azure-pipelines" | "circleci";
type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

const FIXTURE = /(^|\/)(?:fixtures?|__fixtures__|testdata|tests?|examples?|samples?|docs?)\//i;
function systemOf(path: string): System | null {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return "github-actions";
  if (path === ".gitlab-ci.yml") return "gitlab-ci";
  if (path === ".circleci/config.yml") return "circleci";
  if (FIXTURE.test(path)) return null;
  if (/(^|\/)Jenkinsfile$/.test(path)) return "jenkins";
  if (/^azure-pipelines[\w.-]*\.ya?ml$|\/azure-pipelines\.ya?ml$/.test(path)) return "azure-pipelines";
  return null;
}

/** A value from a file is repeated only when it is plain and holds nothing that reads as a secret. */
const plain = (v: unknown): string | null => {
  const s = typeof v === "string" || typeof v === "number" ? String(v) : "";
  return /^[\w .:/@+*!?,()[\]=~^|-]{1,200}$/.test(s) && redactSecrets(s) === s ? s : null;
};
const EXPRESSION = /\$\{|\$\(|\$\[|\$[A-Za-z_]|<<|\{\{/;

interface Found {
  name: string | null;
  triggers: Set<string>;
  /** Environment name to the line that states it, 0 when the line is not found. */
  environments: Map<string, number>;
  unread: Set<string>;
}

/** The first line that states `name` under a line matching `key`. */
function lineOf(lines: string[], key: RegExp, name: string): number {
  const indent = (s: string): number => s.length - s.trimStart().length;
  for (let i = 0; i < lines.length; i++) {
    if (!key.test(lines[i]!)) continue;
    for (let j = i; j < lines.length && (j === i || !lines[j]!.trim() || indent(lines[j]!) > indent(lines[i]!)); j++) {
      if (lines[j]!.includes(name)) return j + 1;
    }
  }
  return 0;
}

function environment(found: Found, lines: string[], value: unknown, where: string): void {
  if (value === undefined || value === null) return;
  const raw = typeof value === "object" ? obj(value)["name"] : value;
  if (typeof raw === "string" && EXPRESSION.test(raw)) { found.unread.add(`${where}: the environment is an expression, not resolved`); return; }
  const name = plain(raw);
  if (name === null) found.unread.add(`${where}: the environment name could not be read`);
  else if (!found.environments.has(name)) found.environments.set(name, lineOf(lines, /^\s*(?:-\s*)?["']?environment["']?\s*:/, name));
}

const job = (name: string): string => `job ${plain(name) ?? "(name not shown)"}`;

/** Event or filter values as "label: a, b"; a value that cannot be repeated is listed as unread. */
function filters(found: Found, label: string, value: unknown): string | null {
  const all = list(value);
  const safe = all.map(plain).filter((v): v is string => v !== null);
  if (safe.length !== all.length) found.unread.add(`some ${label} values of the triggers could not be read`);
  return safe.length ? `${label}: ${safe.join(", ")}` : null;
}
function trigger(found: Found, event: unknown, parts: (string | null)[] = []): void {
  const name = plain(event);
  if (name === null) { found.unread.add("a trigger could not be read"); return; }
  const said = parts.filter(Boolean).join("; ");
  found.triggers.add(said ? `${name} (${said})` : name);
}

function github(found: Found, lines: string[], doc: Obj): void {
  found.name = plain(doc["name"]);
  const on = doc["on"] ?? doc["true"];
  if (typeof on === "string" || Array.isArray(on)) for (const e of list(on)) trigger(found, e);
  else for (const [event, body] of Object.entries(obj(on))) {
    if (event === "schedule") { for (const s of list(body)) trigger(found, event, [filters(found, "cron", obj(s)["cron"])]); continue; }
    trigger(found, event, ["branches", "branches-ignore", "tags", "tags-ignore", "paths", "paths-ignore", "types", "workflows"].map((k) => filters(found, k, obj(body)[k])));
  }
  for (const [id, body] of Object.entries(obj(doc["jobs"]))) {
    environment(found, lines, obj(body)["environment"], job(id));
    if (obj(body)["uses"] !== undefined) found.unread.add(`${job(id)}: calls a reusable workflow, not followed`);
  }
}

const GITLAB_KEYS = new Set(["default", "include", "stages", "variables", "workflow", "image", "services", "cache", "before_script", "after_script", "spec", "<<"]);
function gitlab(found: Found, lines: string[], doc: Obj): void {
  if (doc["include"] !== undefined) found.unread.add("include: the included files are not followed");
  if (obj(doc["workflow"])["rules"] !== undefined) found.unread.add("workflow rules are expressions, not evaluated");
  found.name = plain(obj(doc["workflow"])["name"]);
  for (const [id, body] of Object.entries(doc)) {
    if (GITLAB_KEYS.has(id) || id.startsWith(".")) continue;
    const j = Object.assign({}, ...list(obj(body)["<<"]).map(obj), obj(body)) as Obj;
    const env = j["environment"];
    if (!["stop", "prepare", "verify", "access"].includes(String(obj(env)["action"]))) environment(found, lines, env, job(id));
    if (j["extends"] !== undefined) found.unread.add(`${job(id)}: extends another job, not resolved`);
    if (j["trigger"] !== undefined) found.unread.add(`${job(id)}: starts another pipeline, not followed`);
    if (j["rules"] !== undefined) found.unread.add(`${job(id)}: rules are expressions, not evaluated`);
    for (const key of ["only", "except"]) {
      const v = j[key];
      if (v === undefined) continue;
      const refs = Array.isArray(v) || typeof v === "string" ? v : obj(v)["refs"];
      const said = filters(found, key, refs);
      if (said) found.triggers.add(said);
      if (!Array.isArray(v) && typeof v === "object" && Object.keys(obj(v)).some((k) => k !== "refs")) found.unread.add(`${job(id)}: ${key} conditions are not evaluated`);
    }
  }
}

function azure(found: Found, lines: string[], doc: Obj): void {
  for (const event of ["trigger", "pr"]) {
    const v = doc[event];
    if (v === undefined || v === null) continue;
    if (v === "none") found.triggers.add(`${event}: none`);
    else if (typeof v === "string" || Array.isArray(v)) trigger(found, event, [filters(found, "branches", v)]);
    else trigger(found, event, ["branches", "tags", "paths"].flatMap((k) => {
      const f = obj(v)[k];
      return Array.isArray(f) ? [filters(found, k, f)] : [filters(found, k, obj(f)["include"]), filters(found, `${k} excluded`, obj(f)["exclude"])];
    }));
  }
  for (const s of list(doc["schedules"])) trigger(found, "schedule", [filters(found, "cron", obj(s)["cron"]), filters(found, "branches", obj(obj(s)["branches"])["include"])]);
  const seen = new Set<object>();
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { v.forEach(walk); return; }
    const o = v as Obj;
    if (o["deployment"] !== undefined) environment(found, lines, o["environment"], job(String(o["deployment"])));
    for (const [k, child] of Object.entries(o)) {
      if (k === "template") found.unread.add("a template is referenced, not followed");
      if (k.includes("${{")) found.unread.add("conditional or repeated template expressions are not evaluated");
      walk(child);
    }
  };
  walk(doc);
}

function circle(found: Found, doc: Obj): void {
  if (doc["setup"] === true) found.unread.add("setup configuration: the pipeline it generates is not known");
  if (doc["orbs"] !== undefined) found.unread.add("orbs are referenced, not followed");
  for (const [id, body] of Object.entries(obj(doc["workflows"]))) {
    if (id === "version") continue;
    const w = obj(body);
    if (w["when"] !== undefined || w["unless"] !== undefined) found.unread.add("workflow conditions are not evaluated");
    for (const t of list(w["triggers"])) {
      const s = obj(obj(t)["schedule"]);
      trigger(found, "schedule", [filters(found, "cron", s["cron"]), filters(found, "branches", obj(obj(s["filters"])["branches"])["only"])]);
    }
    for (const entry of list(w["jobs"])) for (const config of Object.values(obj(entry))) {
      for (const [kind, f] of Object.entries(obj(obj(config)["filters"]))) for (const [rule, v] of Object.entries(obj(f))) {
        const said = filters(found, `${plain(kind) ?? "ref"} ${plain(rule) ?? "filter"}`, v);
        if (said) found.triggers.add(said);
      }
    }
  }
}

/** Groovy is not evaluated: only literal triggers inside a `triggers` block are taken. */
function jenkins(found: Found, text: string): void {
  found.unread.add("Groovy is not evaluated, so stages and target environments are not known");
  const code = text.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, "")).replace(/^\s*\/\/.*$/gm, "");
  if (/@Library\b|\blibrary\s*[('"]|\bload\s*[('"]/.test(code)) found.unread.add("shared libraries or loaded scripts are not followed");
  const block = /\btriggers\s*\{([^{}]*)\}/.exec(code)?.[1];
  if (block === undefined) return;
  for (const line of block.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const literal = /^(cron|pollSCM)\s*\(?\s*(?:'([^'$\\]*)'|"([^"$\\]*)")\s*\)?;?$/.exec(line);
    if (literal) trigger(found, literal[1], [filters(found, "schedule", literal[2] ?? literal[3])]);
    else if (/^githubPush\(\);?$/.test(line)) trigger(found, "githubPush");
    else found.unread.add("a trigger is computed or of a kind that is not read");
  }
}

export function pipelineMap(repos: readonly RepoRef[]): MapPart {
  const part: MapPart = { nodes: [], links: [], unread: [] };
  for (const { name: repo, dir } of repos) {
    const files = committedFiles(dir);
    if (!files) { part.unread.push({ repo, path: null, why: "no readable commit" }); continue; }
    const environments = new Set<string>();
    let listed = false;
    for (const path of files.paths) {
      if (/(^|\/)\.azure-pipelines\/.+\.ya?ml$/.test(path)) part.unread.push({ repo, path: redactSecrets(path), why: "may be a pipeline or a template, not read" });
      const system = systemOf(path);
      if (!system || redactSecrets(path) !== path) continue;
      const found: Found = { name: null, triggers: new Set(), environments: new Map(), unread: new Set() };
      const text = files.read(path);
      if (text === null) found.unread.add("the file is too large or could not be read");
      else if (system === "jenkins") jenkins(found, text);
      else {
        let docs: Obj[] | null = null;
        try {
          const parsed: unknown = Bun.YAML.parse(text);
          docs = (Array.isArray(parsed) ? parsed : [parsed]).map(obj);
        } catch { found.unread.add("not readable YAML"); }
        if (docs) {
          const lines = text.split("\n"), doc = Object.assign({}, ...docs) as Obj;
          if (!Object.keys(doc).length) found.unread.add("no pipeline definition found in the file");
          else if (system === "github-actions") github(found, lines, doc);
          else if (system === "gitlab-ci") gitlab(found, lines, doc);
          else if (system === "azure-pipelines") azure(found, lines, doc);
          else circle(found, doc);
        }
      }
      if (!listed) { part.nodes.push(repoNode(repo, files.date)); listed = true; }
      const id = mapId("pipeline", repo, path), source = { repo, path, line: 0, date: files.date };
      part.nodes.push({
        id, kind: "pipeline", name: found.name ?? path, repo, source,
        detail: { system, triggers: [...found.triggers].join("; ") || null, environments: [...found.environments.keys()].join(", ") || null },
      });
      part.links.push({ from: mapId("repository", repo, repo), to: id, kind: "contains", source });
      for (const [env, line] of found.environments) {
        const to = mapId("environment", repo, env), at = { ...source, line };
        if (!environments.has(env)) {
          environments.add(env);
          part.nodes.push({ id: to, kind: "environment", name: env, repo, source: at });
        }
        part.links.push({ from: id, to, kind: "deploys", source: at });
      }
      for (const why of found.unread) part.unread.push({ repo, path, why });
    }
  }
  return part;
}
