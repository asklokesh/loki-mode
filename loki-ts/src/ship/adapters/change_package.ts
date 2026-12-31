// A deploy target that only prepares a change for the team's own change system and never applies it. New file: no adapter owned a target Loki does not write to.
// It reads the repository with git and writes under <recordDir>/packages: no network, no command of the team's, nothing is served.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { DEFAULT_SECRET_SCAN_SH, SECRET_SCAN_FILES } from "../../engine10/stages/deep.ts";
import type { Estate } from "../../estate/index.ts";
import { safeGit, safeGitSpawn } from "../../util/safe_git.ts";
import { changeOf, type ChangedFile } from "../change.ts";
import type { Reach } from "../change_reach.ts";
import { readShipJournal } from "../ledger.ts";
import { type DeployPlan, type DeployRequest, type DeployResult } from "../providers.ts";

const SCHEMA = "loki.change_package/1";
type Status = ChangedFile["status"];
type Cobol = typeof import("../../estate/cobol.ts");
type Run = "unknown" | { verdict: "VERIFIED"; run_id: string; receipt_sha256: string };
interface Manifest {
  schema: typeof SCHEMA; commit: string; base: string | null; files: { path: string; status: Status; sha256: string | null }[];
  systems: string[] | null; touched: string[] | null; dependents: unknown[] | null; unread: unknown[] | null;
  lists: { path: string; sha256: string }[];
  way_back: string[]; earlier: { environment: string; commit: string; released: Released }[]; release_by: string[] | null; needs_yes: Reach["needs_yes"] | null; proof: Proof | null; run: Run; not_done: string[];
}
type Released = "unknown" | { by: string; at: string };
interface Proof {
  commit: string; region: string; stand_in: boolean; comparison: { equal: boolean; compared: number; differ: string[]; not_run: string[] };
  planted: { name: string; caught: boolean | null }[]; unchanged: boolean; reasons: string[];
}
interface Unit { id: string; kind: string; name: string; file: string }
interface Logged { environment: string; commit: string; paths: string[] }
interface Built { dir: string; manifest: Manifest; out: Map<string, string | Buffer>; newest: string | null; elsewhere: number }
type Entry = { mode: string; sha: string };
interface Seen { estate: Estate; reach: Reach | null; reachFailed: string; systems: string[]; units: Unit[]; touched: string[]; dependents: unknown[]; unread: unknown[] }

const said = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200);
const inside = (path: string): boolean => path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
const sha256 = (body: string | Buffer): string => createHash("sha256").update(body).digest("hex");
const unique = <T>(list: T[]): T[] => [...new Map(list.map((x) => [JSON.stringify(x), x])).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, x]) => x);

function treeOf(repo: string, commit: string): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const row of safeGit(repo, ["ls-tree", "-r", "-z", "--full-tree", commit]).split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t"), [mode, , sha] = row.slice(0, tab).split(" ");
    out.set(row.slice(tab + 1), { mode: mode!, sha: sha! });
  }
  return out;
}

/** The bytes of regular files, in one git call. A link or a submodule is not a file here. */
function blobs(repo: string, tree: Map<string, Entry>, paths: readonly string[]): Map<string, Buffer> {
  const want = paths.filter((p) => tree.get(p)?.mode.startsWith("100") && inside(p));
  const out = new Map<string, Buffer>();
  if (!want.length) return out;
  const got = safeGitSpawn(repo, ["cat-file", "--batch"], { input: want.map((p) => tree.get(p)!.sha).join("\n") + "\n", maxBuffer: Infinity });
  if (got.status !== 0) throw new Error("git could not read the files of the change");
  let at = 0;
  for (const path of want) {
    const end = got.stdout.indexOf(10, at), size = Number(got.stdout.subarray(at, end).toString().split(" ")[2]);
    if (end < 0 || !Number.isSafeInteger(size)) throw new Error(`git could not read ${path}`);
    out.set(path, got.stdout.subarray(end + 1, end + 1 + size));
    at = end + 2 + size;
  }
  return out;
}

/** True or false as git answers; anything else throws, so an unknown order is never read as a good one. */
function ancestor(repo: string, older: string, newer: string): boolean {
  const got = safeGitSpawn(repo, ["merge-base", "--is-ancestor", older, newer]);
  if (got.status !== 0 && got.status !== 1) throw new Error(`git cannot say whether ${older.slice(0, 12)} comes before ${newer.slice(0, 12)}`);
  return got.status === 0;
}

/** Every package this target ever got, oldest first within an environment. A package written again keeps what it held before. */
function logged(root: string): Logged[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).sort().flatMap((environment) => {
    const file = join(root, environment, "order.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => ({ environment, ...(JSON.parse(l) as { commit: string; paths: string[] }) }));
  });
}

/** What the estate readers see in one commit, from a copy of its files under `scratch` that is removed again. With `change`, also what that change reaches. */
async function estateOf(repo: string, scratch: string, tree: Map<string, Entry>, asked: string[], change?: { files: ChangedFile[]; was: Estate | null }): Promise<Seen> {
  const estate = await import("../../estate/index.ts");
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, ".tree-"));
  try {
    const files = blobs(repo, tree, [...tree.keys()]);
    for (const [path, bytes] of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), bytes);
    }
    const e = estate.readEstate(root, [...files.keys()]);
    const touched: string[] = estate.unitsIn(e, asked).map((u: string | { id: string }) => (typeof u === "string" ? u : u.id));
    let reach: Reach | null = null, reachFailed = "";
    if (change) {
      try {
        reach = (await import("../change_reach.ts")).reachOf(root, [...files.keys()], change.files, change.was);
      } catch (error) {
        reachFailed = said(error);
      }
    }
    const seen: Seen = {
      estate: e, reach, reachFailed,
      systems: e.systems.map((s: { kind: string }) => s.kind) as string[],
      units: e.systems.filter((s: { kind: string }) => s.kind === "salesforce" || s.kind === "cobol").flatMap((s: { facts: { units: Unit[] } }) => s.facts.units) as Unit[],
      touched,
      dependents: [...estate.dependentsOf(e, touched)] as unknown[],
      unread: [...estate.unreadIn(e, asked)] as unknown[],
    };
    return JSON.parse(JSON.stringify(seen).replaceAll(JSON.stringify(`${root}/`).slice(1, -1), "")) as Seen;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The files that do not leave the repository: the push scan's two matchers (content and file name) flag them, or they hold a configured secret value. */
function secretsAmong(scratch: string, files: Map<string, Buffer>, values: string[]): Set<string> {
  const found = new Set([...files].filter(([, bytes]) => values.some((v) => v.length >= 4 && bytes.includes(v))).map(([path]) => path));
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, ".scan-"));
  try {
    for (const [path, bytes] of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), bytes);
    }
    const names = [...files.keys()];
    for (let i = 0; i < names.length; i += 500) {
      // "./" so that a folder at the root is seen as a folder, as in the push scan.
      const got = spawnSync("bash", ["-c", SECRET_SCAN_FILES, "_", DEFAULT_SECRET_SCAN_SH, "both", ...names.slice(i, i + 500).map((n) => `./${n}`)], { cwd: root, encoding: "utf8", maxBuffer: Infinity });
      const hits = got.stdout?.split("\n").filter(Boolean) ?? [];
      if (got.status !== 0 && !(got.status === 1 && hits.length)) throw new Error("the secret scan did not finish");
      for (const hit of hits) found.add(hit.slice(2));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return found;
}

// ---------- Salesforce ----------

const METADATA: Record<string, string> = {
  "apex-class": "ApexClass", "apex-test": "ApexClass", "apex-trigger": "ApexTrigger", flow: "Flow", object: "CustomObject", rollup: "CustomField",
  formula: "CustomField", "validation-rule": "ValidationRule", "permission-set": "PermissionSet", lwc: "LightningComponentBundle", aura: "AuraDefinitionBundle",
};
/** The unit a file is part of. A file that only mentions a component (a plain field of an object) is not that component. */
function componentOf(path: string, units: readonly Unit[]): Unit | undefined {
  const bundle = /^(.*?(?:^|\/)(lwc|aura)\/[^/]+\/)/.exec(path);
  const main = path.replace(/\.(cls|trigger)-meta\.xml$/, ".$1");
  const suffix: [RegExp, string[]][] = [[/\.cls$/, ["apex-class", "apex-test"]], [/\.trigger$/, ["apex-trigger"]], [/\.flow-meta\.xml$/, ["flow"]],
    [/\.object-meta\.xml$/, ["object"]], [/\.field-meta\.xml$/, ["rollup", "formula"]], [/\.validationRule-meta\.xml$/, ["validation-rule"]], [/\.permissionset-meta\.xml$/, ["permission-set"]]];
  const kinds = suffix.find(([re]) => re.test(main))?.[1];
  if (kinds) return units.find((u) => u.file === main && kinds.includes(u.kind));
  return bundle ? units.find((u) => u.kind === bundle[2] && u.file.startsWith(bundle[1]!)) : undefined;
}

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function packageXml(members: readonly [string, string][], version: string): string {
  const types = [...new Set(members.map(([t]) => t))].sort().map((type) =>
    `  <types>\n${[...new Set(members.filter(([t]) => t === type).map(([, n]) => n))].sort().map((n) => `    <members>${xml(n)}</members>\n`).join("")}    <name>${type}</name>\n  </types>\n`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n${types.join("")}  <version>${version}</version>\n</Package>\n`;
}

/** package.xml and destructiveChanges.xml, or the reasons there is neither: a list that leaves a component out is not written. */
function salesforce(head: Map<string, Buffer>, files: ChangedFile[], now: Unit[] | null, before: Unit[]): { out: [string, string][]; not: string[] } {
  const unmade = (why: string) => ({ out: [], not: [`no package.xml: ${why}`] });
  const projects = [...head.keys()].filter((p) => /(^|\/)sfdx-project\.json$/.test(p) && !/(^|\/)node_modules\//.test(p));
  if (!projects.length) return files.some((f) => /\.(cls|trigger)$|-meta\.xml$/.test(f.path)) ? unmade("there is no sfdx-project.json at this commit, so there is no sourceApiVersion") : { out: [], not: [] };
  if (projects.length > 1) return unmade("there is more than one sfdx-project.json");
  const base = projects[0]!.slice(0, -"sfdx-project.json".length);
  let project: { sourceApiVersion?: unknown; packageDirectories?: { path?: unknown }[] };
  try { project = JSON.parse(head.get(projects[0]!)!.toString("utf8").replace(/^\uFEFF/, "")); }
  catch { return unmade("sfdx-project.json cannot be parsed"); }
  const dirs = (project.packageDirectories ?? []).flatMap((d) => (typeof d.path === "string" ? [d.path.replace(/^\.\//, "").replace(/\/+$/, "")] : []))
    .map((d) => (d === "" || d === "." ? base : `${base}${d}/`));
  const inDirs = (path: string): boolean => (dirs.length ? dirs.some((d) => path.startsWith(d)) : path.startsWith(base));
  const source = files.filter((f) => !/(^|\/)__tests__\/|(^|\/)(\.[^/]*|jsconfig\.json)$/.test(f.path));
  const mine = source.filter((f) => inDirs(f.path));
  const outside = source.filter((f) => !inDirs(f.path) && /\.(cls|trigger)$|-meta\.xml$/.test(f.path)).map((f) => f.path);
  const left = outside.length ? [`not in package.xml, outside the packageDirectories of sfdx-project.json: ${outside.join(", ")}`] : [];
  const none = (why: string) => ({ out: [], not: [`no package.xml: ${why}`, ...left] });
  if (!mine.length) return { out: [], not: left };
  if (!now) return none("the Salesforce components could not be read");
  const version = project.sourceApiVersion;
  if (typeof version !== "string" || !/^\d{1,3}\.\d$/.test(version)) return none("sfdx-project.json names no sourceApiVersion");
  const keep: [string, string][] = [], gone: [string, string][] = [], unmapped: string[] = [];
  for (const f of mine) {
    const there = componentOf(f.path, now), was = f.status === "deleted" ? componentOf(f.path, before) : undefined;
    const unit = there ?? was, type = unit && METADATA[unit.kind];
    if (!unit || !type) unmapped.push(f.path);
    else (there || now.some((u) => u.name === unit.name && METADATA[u.kind] === type) ? keep : gone).push([type, unit.name]);
  }
  if (unmapped.length) return none(`no metadata type is known for ${unmapped.join(", ")}`);
  return { out: [["package.xml", packageXml(keep, version)], ...(gone.length ? [["destructiveChanges.xml", packageXml(gone, version)] as [string, string]] : [])], not: left };
}

// ---------- ABAP ----------

/** objects.txt from abapGit file names. Outside a repository with .abapgit.xml only the common object types count, so tsconfig.base.json is not an object,
 *  and an XML or JSON file also needs ABAP source beside it or the package.devc.xml of an abapGit folder, so a UI5 Main.view.xml is not one. */
const objectOf = (type: string, name: string): string => `${type.toUpperCase()} ${name.replace(/#/g, "/").replace(/%23/g, "#").toUpperCase()}`;
function abap(head: Map<string, Entry>, files: ChangedFile[], had: ReadonlySet<string>): { out: [string, string][]; not: string[]; added: string[] } {
  const repository = [...head.keys()].some((p) => /(^|\/)\.abapgit\.xml$/.test(p));
  const all = [...head.keys(), ...files.map((f) => f.path)].map((p) => p.toLowerCase());
  const found = new Set<string>(), gone = new Set<string>(), not: string[] = [];
  const skipped: string[] = [], unsure: string[] = [];
  for (const f of files) {
    const m = /^([^.]+)\.([a-z0-9]{4})(?:\..+)?\.([a-z0-9]+)$/.exec(f.path.slice(f.path.lastIndexOf("/") + 1).toLowerCase());
    if (!m) continue;
    if (!repository) {
      const known = /^(clas|intf|prog|fugr|ddls|tabl|view|dtel|doma|ttyp|tran|enho|enhs|sxci|sxsd|cmod)$/.test(m[2]!) && /^(abap|xml|asddls|asdcls|asddlxs|asbdef|srvdsrv|baseinfo|json)$/.test(m[3]!);
      const folder = f.path.slice(0, f.path.lastIndexOf("/") + 1).toLowerCase(), stem = `${folder}${m[1]}.${m[2]}.`;
      const shown = !/^(xml|json)$/.test(m[3]!) || all.some((p) => p === `${folder}package.devc.xml` || (p.startsWith(stem) && /\.(abap|asddls)$/.test(p)));
      if (!known || !shown) {
        if (known) unsure.push(f.path);
        else if (/^(abap|xml|asddls|asdcls|asddlxs|asbdef|srvdsrv)$/.test(m[3]!)) skipped.push(f.path);
        continue;
      }
    }
    if (m[2] === "devc") { not.push(`${f.path} is not in objects.txt: its file name does not name the package`); continue; }
    const object = objectOf(m[2]!, m[1]!);
    found.add(object);
    if (f.status === "deleted") gone.add(object);
  }
  if (found.size || skipped.some((p) => !p.toLowerCase().endsWith(".xml"))) unsure.push(...skipped);
  if (unsure.length) not.push(`not in objects.txt, there is no .abapgit.xml to say what these are: ${unsure.sort().join(", ")}`);
  if (gone.size) not.push(`objects.txt does not say what to delete: files were removed for ${[...gone].sort().join(", ")}`);
  // with no tree before, nothing is known to be new: an object already in the system must never be named for deletion
  const before = new Set([...had].map((p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase().split(".")).map(([name, type]) => objectOf(type ?? "", name ?? "")));
  const added = had.size ? [...found].filter((o) => !gone.has(o) && !before.has(o)).sort() : [];
  return { out: found.size ? [["objects.txt", [...found].sort().join("\n") + "\n"]] : [], not, added };
}

// ---------- mainframe ----------

/** A file's member type and name, classified as the reader classifies it. A file only a COPY makes a copybook is one when the reader found it so (`copied`). */
function memberOf(cobol: Cobol, path: string, copied: ReadonlySet<string>, mainframeTree: boolean): string | null {
  const kind = cobol.kindOf(path), ext = extname(path);
  // Other systems use these endings too.
  if (!kind || (kind === "maybe" && !copied.has(path)) || (!mainframeTree && /^\.(dcl|job|copy)$/i.test(ext))) return null;
  const proc = /^\.(prc|proc)$/i.test(ext) || (!ext && /(^|[/.])PROCLIB\/[^/]+$/i.test(path));
  const type = kind === "program" ? "PROGRAM" : kind !== "jcl" ? "COPYBOOK" : proc ? "PROC" : "JOB";
  return `${type} ${path.slice(path.lastIndexOf("/") + 1, path.length - ext.length).toUpperCase()}`;
}

const DATABASE_FILE = /\.(sql|ddl|db2)$|(^|\/)ddl\/[^/.]+$/i;
const some = (list: readonly string[]): string => `${list.slice(0, 10).join(", ")}${list.length > 10 ? `, and ${list.length - 10} more` : ""}`;

/** members.txt: what changed, then the programs the reach shows to use it, however far: "recompile" for one that includes or calls, "bind check" for one that
 *  reads or writes a changed table. With it, what no check here did for what the change holds.
 *  A member counts as deleted only when the commit holds no file of its type and name anywhere. */
function mainframe(repo: string, head: Map<string, Entry>, files: ChangedFile[], cobol: Cobol, seen: { units: Unit[]; reach: Reach | null | undefined }, unread: number, verb: "deploy" | "rollback"): { out: [string, string][]; not: string[] } {
  const copied = new Set(seen.units.filter((u) => u.kind === "copybook").map((u) => u.file));
  const tree = cobol.reader.detects([...head.keys(), ...files.map((f) => f.path)], "");
  const member = (path: string): string | null => memberOf(cobol, path, copied, tree);
  const there = new Set([...head.keys()].map(member)), gone = new Map<string, boolean>(), not: string[] = [];
  const sources: { member: string; path: string; removed: string }[] = [];
  for (const f of files) {
    const name = member(f.path), other = cobol.NOT_READ[extname(f.path).toLowerCase()];
    if (name) {
      gone.set(name, !there.has(name));
      sources.push({ member: name, path: f.path, removed: f.removed });
    } else if (other) not.push(`${f.path} is not in members.txt: ${other} is not read`);
    else if (tree && cobol.kindOf(f.path) === "maybe") not.push(`${f.path} is not in members.txt: ${seen.reach === undefined ? "whether it is a member is unknown, because the code could not be read" : "no COPY that was read names it"}`);
  }
  const again = new Map<string, { how: string; certain: boolean; path: string }>();
  const programs = new Map(seen.units.filter((u) => u.kind === "program").map((u) => [u.id, u.file]));
  for (const u of seen.reach?.units ?? []) {
    for (const d of u.dependents) {
      const file = programs.get(d.id);
      // for a table only its readers and writers need a bind, not their callers; a name only spoken of (`table:`, a dataset) is not a source
      const how = u.system === "sql" ? (d.via === "reads" || d.via === "writes" ? "bind check" : null)
        : (d.via === "includes" || d.via === "calls") && !/^(table|dataset):/.test(u.id) ? "recompile" : null;
      if (!how || !file || !head.has(file)) continue;
      const name = member(file), before = name ? again.get(name) : undefined;
      if (name && !gone.has(name)) again.set(name, { how: before?.how === "recompile" ? "recompile" : how, certain: d.certain || (before?.certain ?? false), path: file });
    }
  }
  const has = (type: RegExp): boolean => [...gone.keys()].some((m) => type.test(m));
  if (has(/^(PROGRAM|COPYBOOK) /)) {
    not.push("no check here compiled or link-edited a COBOL program or copybook");
    not.push(!seen.reach ? "which programs to recompile or relink is unknown: what the change reaches could not be worked out"
      : `members.txt marks "recompile" only on programs the files here show to include or call what changed; dynamic calls and programs kept elsewhere are not seen${unread ? `, and ${unread} files here were not read, so the list may be incomplete` : ""}`);
  }
  if (has(/^(JOB|PROC) /)) not.push("no check here ran or validated the JCL");

  const scripts = files.filter((f) => DATABASE_FILE.test(f.path));
  if (scripts.length) not.push(`no check here ran a database script against a database, and the package applies none: ${some(scripts.map((f) => f.path))}`);
  for (const [name, { path }] of again) sources.push({ member: name, path, removed: "" });
  const text = blobs(repo, head, sources.map((s) => s.path));
  const sql = unique(sources.filter((s) => /\bEXEC\s+SQL\b/i.test(`${text.get(s.path)?.toString("latin1") ?? ""}\n${s.removed}`)).map((s) => s.member));
  if (sql.length) not.push(`no check here bound a DB2 plan or package; there is embedded SQL in ${some(sql)}`);
  if (verb === "rollback" && scripts.length) {
    const missing = scripts.filter((f) => f.status === "deleted").map((f) => f.path), older = scripts.filter((f) => f.status !== "deleted").map((f) => f.path);
    not.push(`database changes are not undone by this package${missing.length ? `; only missing from it, not reversed: ${some(missing)}` : ""}${older.length ? `; the earlier text of a file, not a script that reverses the later one: ${some(older)}` : ""}`);
  }

  const lines = [...[...gone].map(([name, deleted]) => `${name}${deleted ? " deleted" : ""}`),
    ...[...again].map(([name, a]) => `${name} ${a.how}${a.certain ? "" : " not certain"}`)].sort();
  return { out: lines.length ? [["members.txt", lines.join("\n") + "\n"]] : [], not };
}

// ---------- what was measured and what was released ----------

const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
/** The region comparison `loki modernize region compare --commit` left for this commit, or why there is none. */
function proofOf(recordDir: string, commit: string): { proof: Proof; body: Buffer } | { not: string } {
  const file = join(recordDir, "region", `${commit}.json`);
  const none = (why: string) => ({ not: `behaviour was not compared in a test region: ${why}` });
  let body: Buffer, j: Partial<Proof> & { schema?: unknown };
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { not: "behaviour was not compared in a test region" };
    if (!stat.isFile()) return none("the proof is not a regular file");
    body = readFileSync(file);
    j = JSON.parse(body.toString("utf8"));
  } catch {
    return none("the proof cannot be read");
  }
  if (j?.schema !== "loki.region_proof/1") return none("the proof has another schema");
  if (j.commit === null) return none("the region did not say which commit it ran");
  if (j.commit !== commit) return none("the proof is of another commit");
  const { region, stand_in, comparison: c, planted, unchanged, reasons } = j;
  if (typeof region !== "string" || !/^[^\r\n]+$/.test(region) || typeof stand_in !== "boolean" || typeof unchanged !== "boolean" || !texts(reasons) ||
      typeof c?.equal !== "boolean" || !Number.isSafeInteger(c.compared) || !texts(c.differ) || !texts(c.not_run) ||
      !Array.isArray(planted) || !planted.every((p) => typeof p?.name === "string" && (typeof p.caught === "boolean" || p.caught === null)))
    return none("the proof does not hold what it should");
  // A proof that says unchanged and shows otherwise is not believed.
  if (unchanged && !(c.equal && c.compared > 0 && !c.differ.length && !c.not_run.length && planted.length && planted.every((p) => p.caught === true)))
    return none("the proof says unchanged and its own results do not");
  return { proof: { commit, region, stand_in, comparison: c, planted, unchanged, reasons }, body };
}

/** Who released this target's build of a commit in an environment, from a signed acceptance that names both. Anything less is unknown.
 *  `last`: the commit of the newest such acceptance in the environment, `own` aside: what was released before this package, so a repeat after its own
 *  release says the same. */
function releases(recordDir: string, target: string): { of: (environment: string, commit: string) => Released; last: (environment: string, own: string) => string | null } {
  const lines = readShipJournal(recordDir).lines.filter((l) => l.trusted && l.kind === "accept" && l.data["end"] === "accepted" && l.data["rehearsal"] !== true &&
    l.target === target && !!l.by && (l.data["now"] as { commit?: unknown } | undefined)?.commit === l.commit);
  return {
    of: (environment, commit) => {
      const l = lines.findLast((l) => l.environment === environment && l.commit === commit);
      return l?.by ? { by: l.by, at: l.at } : "unknown";
    },
    last: (environment, own) => lines.findLast((l) => l.environment === environment && l.commit !== own)?.commit ?? null,
  };
}

// ---------- the package ----------

async function build(r: DeployRequest, verb: "deploy" | "rollback"): Promise<Built | { refused: string }> {
  if (![r.target.name, r.environment, r.commit].every((part) => inside(part) && !part.includes("/"))) return { refused: "the target, environment or commit cannot name a folder" };
  if (!r.target.approvers?.length) return { refused: `the target ${r.target.name} names nobody to release it. Add "approvers": ["NAME"] to this target in .loki/policies.json.` };
  const root = join(r.recordDir, "packages", r.target.name), env = join(root, r.environment), dir = join(env, r.commit);
  const all = logged(root), newest = all.findLast((l) => l.environment === r.environment)?.commit ?? null;
  const replay = newest === r.commit && existsSync(join(dir, "manifest.json")) ? (JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest) : null;
  const base = replay ? replay.base : newest;
  const files = changeOf(r.repoDir, base, r.commit).files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const paths = files.map((f) => f.path), changed = new Set(paths);
  if (!paths.every((p) => inside(p) && !p.includes("\n"))) return { refused: "the change holds a path that leaves the repository or holds a line break" };
  // Asked on every call, a repeat too: another environment may have been packaged since this one was written.
  const shared = all.filter((l) => l.commit !== r.commit && l.paths.some((p) => changed.has(p)));
  for (const l of shared) {
    // A take-back goes behind the packages it takes back; a commit on another line is refused either way.
    if (ancestor(r.repoDir, l.commit, r.commit) || (verb === "rollback" && ancestor(r.repoDir, r.commit, l.commit))) continue;
    return { refused: `the ${l.environment} package of ${l.commit.slice(0, 12)} changes ${l.paths.find((p) => changed.has(p))}, and ${r.commit.slice(0, 12)} does not contain that commit` };
  }
  // Nothing says an earlier package was released, so every one of this environment is named, whether or not it shares a file.
  const prior = all.filter((l) => l.environment === r.environment && l.commit !== r.commit);
  const released = releases(r.recordDir, r.target.name);
  const earlier = unique([...prior, ...shared].map((l) => ({ environment: l.environment, commit: l.commit, released: released.of(l.environment, l.commit) })));

  const head = treeOf(r.repoDir, r.commit);
  const kept = files.filter((f) => f.status !== "deleted");
  const bytes = blobs(r.repoDir, head, kept.map((f) => f.path));
  const out = new Map<string, string | Buffer>(), not: string[] = [];
  if (base && released.last(r.environment, r.commit) !== base) {
    const why = released.of(r.environment, base) === "unknown" ? "which is unknown" : "but another commit was released after it";
    not.push(`the package holds only the changes since ${base.slice(0, 12)} and assumes that commit was released, ${why}`);
  }
  const measured = proofOf(r.recordDir, r.commit);
  const secret = secretsAmong(r.recordDir, bytes, Object.values(r.secrets));
  for (const f of kept) {
    const got = bytes.get(f.path);
    if (secret.has(f.path)) not.push(`${f.path} looks like it holds a secret, so it is not in files/`);
    else if (got) out.set(`files/${f.path}`, got);
    else not.push(`${f.path} is not a regular file, so it is not in files/`);
  }

  let now = null as Seen | null, was = null as Seen | null;
  try {
    const removed = files.filter((f) => f.status === "deleted").map((f) => f.path);
    // the tree before is read for a changed file too: a unit its lines took out is in no file of the new tree
    if (base && files.some((f) => f.status !== "added")) was = await estateOf(r.repoDir, r.recordDir, treeOf(r.repoDir, base), removed);
    now = await estateOf(r.repoDir, r.recordDir, head, paths, { files, was: was?.estate ?? null });
  } catch (e) {
    now = was = null;
    not.push(`what the change touches and what depends on it is unknown: ${said(e).replace(/\S*\.tree-\w+/g, "<copy>")}`);
  }
  // A file nobody read can hold a use of what changed, whether or not the change touches it.
  const elsewhere = [...new Set(now?.reach?.elsewhere.map((u) => u.file))];
  if (elsewhere.length) not.push(`${elsewhere.length} unchanged files were not read, so a use in them is not shown: ${some(elsewhere)}`);
  if (now && !now.reach) not.push("whether every unchanged file was read is unknown");
  const unread = new Set([...(now?.reach?.unread.map((u) => u.file) ?? []), ...elsewhere]).size;
  const cobol = await import("../../estate/cobol.ts");
  const mine = { units: [...(now?.units ?? []), ...(was?.units ?? [])], reach: now?.reach };
  const projects = blobs(r.repoDir, head, [...head.keys()].filter((p) => p.endsWith("sfdx-project.json")));
  const sap = abap(head, files, new Set(base ? treeOf(r.repoDir, base).keys() : []));
  for (const part of [salesforce(projects, files, now?.units ?? null, was?.units ?? []), sap, mainframe(r.repoDir, head, files, cobol, mine, unread, verb)]) {
    for (const [name, text] of part.out) out.set(name, text);
    not.push(...part.not);
  }
  // The proof leaves the repository with the package, so it is scanned as the files are.
  let proof: Proof | null = null;
  if ("not" in measured) not.push(measured.not);
  else if (secretsAmong(r.recordDir, new Map([["region-proof.json", measured.body]]), Object.values(r.secrets)).size)
    not.push("behaviour was not compared in a test region: the proof looks like it holds a secret, so it is not in the package");
  else {
    proof = measured.proof;
    out.set("region-proof.json", measured.body);
  }

  let run: Run = "unknown";
  try {
    const sealed = await (await import("../environments.ts")).verifiedReceipt(r.repoDir, r.recordDir, r.commit);
    if ("why" in sealed) not.push(`no VERIFIED run receipt for this commit: ${sealed.why}`);
    else {
      run = { verdict: "VERIFIED", run_id: sealed.run_id, receipt_sha256: sealed.sha256 };
      if (base) not.push(`the run receipt covers that run's own change, which may be less than everything since ${base.slice(0, 12)} in this package`);
    }
  } catch (e) {
    not.push(`the run receipt of this commit could not be checked: ${said(e)}`);
  }
  // With no system read nothing was looked at, so an empty list would not be an answer.
  const reach = now?.reach ?? null, needs = reach?.systems?.length ? reach.needs_yes : null;
  if (!needs) not.push(`what needs a person's yes is unknown: ${!now ? "the code could not be read" : now.reachFailed || (reach?.systems ? "no system Loki reads was found in the change" : "the systems the change reaches are not known")}`);
  if (reach) {
    try { out.set("reach.json", JSON.stringify(reach, null, 2) + "\n"); }
    catch (e) { not.push(`reach.json could not be written: ${said(e)}`); }
  }

  // The package runs nothing in a system, and holds no result of a check that did.
  if (projects.size && files.some((f) => /\.(cls|trigger|js|html|cmp)$|-meta\.xml$/.test(f.path))) not.push("no Apex test and no validation deploy ran in a Salesforce org for this package");
  if (sap.out.length || files.some((f) => /\.(abap|asddls)$/i.test(f.path))) not.push("no ABAP Unit test, ATC check or activation ran in an SAP system for this package");
  if (!base) not.push("there is no earlier package for this environment, so this one holds every file of the repository at this commit, not only the change");
  const links = [...head].filter(([, e]) => !e.mode.startsWith("100")).length;
  if (now?.systems.length && links) not.push(`${links} link${links === 1 ? "" : "s"} or submodule${links === 1 ? " was" : "s were"} not read, so a use of this change from there is not shown`);
  const last = released.last(r.environment, r.commit);
  const way_back = verb === "rollback" ? [`this package takes ${base ? base.slice(0, 12) : "the earlier release"} back to ${r.commit.slice(0, 12)}`] : [
    "save what the system holds now before you import this",
    `loki deploy rollback --target ${r.target.name} --environment ${r.environment} --by NAME --reason TEXT --expected-deploy ID writes a package back only to an earlier release that a named person accepted or that Loki recorded as live and healthy, and refuses otherwise; ${last ? `the newest release recorded before this one is ${last.slice(0, 12)}` : "no earlier release is recorded"}`];
  if (sap.added.length) way_back.push(`objects.txt cannot say what to delete: to take this back, delete by hand what it added: ${sap.added.join(", ")}`);

  const manifest: Manifest = {
    schema: SCHEMA, commit: r.commit, base,
    files: files.map((f) => ({ path: f.path, status: f.status, sha256: out.has(`files/${f.path}`) ? sha256(bytes.get(f.path)!) : null })),
    systems: now && now.systems,
    touched: now && unique([...now.touched, ...(was?.touched ?? [])]),
    dependents: now && unique([...now.dependents, ...(was?.dependents ?? [])]),
    unread: now && unique([...now.unread, ...(was?.unread ?? []), ...(reach?.unread ?? [])]),
    // Every other file of the package; those under files/ have theirs above.
    lists: [...out].filter(([name]) => !name.startsWith("files/")).map(([path, body]) => ({ path, sha256: sha256(body) })),
    way_back, earlier, release_by: r.target.approvers, needs_yes: needs, proof, run, not_done: not,
  };
  out.set("README.txt", readme(manifest, r, verb));
  manifest.lists.push({ path: "README.txt", sha256: sha256(out.get("README.txt")!) });
  out.set("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  return { dir, manifest, out, newest, elsewhere: elsewhere.length };
}

/** The package in words, for the person who carries it. Names come from the repository: one line each, no control characters. */
function readme(m: Manifest, r: DeployRequest, verb: "deploy" | "rollback"): string {
  const one = (t: unknown): string => String(t).replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
  const part = (head: string, rows: string[], none: string): string[] => [head, ...(rows.length ? rows.map((x) => `- ${one(x)}`) : [none]), ""];
  const unread = (m.unread ?? []) as { file: string; line: number | null; why: string }[];
  const p = m.proof;
  return [
    `${verb === "rollback" ? "Take-back" : "Change"} package for ${r.target.name}, ${r.environment}, commit ${m.commit}. Nothing was applied to any system.`, "",
    ...part("Changed files", m.files.map((f) => `${f.status} ${f.path}${f.sha256 || f.status === "deleted" ? "" : " (not in files/)"}`), "none"),
    ...part("Lists to import from", m.lists.map((l) => l.path).filter((x) => /\.(xml|txt)$/.test(x) && x !== "README.txt"), "none was written"),
    ...part("Needs a person's yes", (m.needs_yes ?? []).map((n) => `${n.what}: ${n.why}, ${n.detail}`), m.needs_yes ? "nothing the readers found" : "unknown"),
    ...part("Not read", unread.map((u) => `${u.file}${u.line === null ? "" : `:${u.line}`}: ${u.why}`), m.unread ? "nothing the readers reported" : "unknown: the code could not be read"),
    ...part("Checks", [
      ...(p ? [`behaviour compared in ${p.region}${p.stand_in ? " (stand-in)" : ""}: ${p.unchanged ? "unchanged" : "not shown unchanged"}`] : []),
      ...(m.run === "unknown" ? [] : [`run receipt of this commit: VERIFIED, run ${m.run.run_id}`]),
    ], "none is recorded in this package"),
    ...part("Not checked or not done", m.not_done, "nothing further is recorded"),
    ...part("Way back", m.way_back, "unknown"),
    `Released by: ${m.release_by?.map(one).join(" or ")}. After the release, record it with loki deploy accept (the deploy printed the full command).`, "",
  ].join("\n");
}

/** What the person who releases it reads: what needs a yes, what was proven, and how to record the release. */
function noteOf(r: DeployRequest, got: Built): string {
  const { needs_yes: needs, proof, release_by } = got.manifest;
  const caught = proof?.planted.filter((p) => p.caught === true).length;
  const proven = proof?.unchanged
    ? `behaviour unchanged in ${proof.region}, ${caught} of ${proof.planted.length} planted versions caught${proof.stand_in ? " (stand-in)" : ""}`
    : "behaviour not shown unchanged";
  const open = got.manifest.not_done.length;
  return `ready at ${got.dir}; read README.txt there${open ? ` (${open} not checked or not done)` : ""}; ${needs ? `${needs.length} need a person's yes` : "what needs a yes: unknown"}${got.elsewhere ? ` (${got.elsewhere} unchanged files not read)` : ""}; ${proven}; ${release_by!.join(" or ")} releases it; ` +
    `then record it: loki deploy accept --target ${r.target.name} --environment ${r.environment} --expected-deploy ${r.id} --by NAME --reason "<change number, return codes>"`;
}

async function put(r: DeployRequest, verb: "deploy" | "rollback"): Promise<DeployResult> {
  const no = (why: string): DeployResult => ({ ok: false, ref: null, url: null, note: `no package was written: ${why}` });
  try {
    const got = await build(r, verb);
    if ("refused" in got) return no(got.refused);
    const env = dirname(got.dir);
    mkdirSync(env, { recursive: true });
    const next = mkdtempSync(join(env, ".next-"));
    try {
      for (const [path, body] of got.out) {
        mkdirSync(dirname(join(next, path)), { recursive: true });
        writeFileSync(join(next, path), body);
      }
      // a package someone may already have carried is kept beside the new one
      const before = join(got.dir, "manifest.json");
      if (existsSync(before) && readFileSync(before, "utf8") !== got.out.get("manifest.json")) {
        let n = 1;
        while (existsSync(`${got.dir}.before-${n}`)) n++;
        renameSync(got.dir, `${got.dir}.before-${n}`);
      }
      rmSync(got.dir, { recursive: true, force: true });
      renameSync(next, got.dir);
    } finally {
      rmSync(next, { recursive: true, force: true });
    }
    if (got.newest !== r.commit) appendFileSync(join(env, "order.jsonl"), JSON.stringify({ commit: r.commit, paths: got.manifest.files.map((f) => f.path) }) + "\n");
    return { ok: true, unseen: true, ref: got.dir, url: null, note: noteOf(r, got) };
  } catch (e) {
    return no(said(e));
  }
}

async function plan(r: DeployRequest): Promise<DeployPlan> {
  try {
    const got = await build(r, "deploy");
    if ("refused" in got) return { ok: false, changes: [], note: `no package would be written: ${got.refused}` };
    return { ok: true, changes: [...got.out.keys()].map((p) => join(got.dir, p)), note: `a deploy would write these files and apply nothing${got.manifest.not_done.length ? `; not done: ${got.manifest.not_done.join("; ")}` : ""}` };
  } catch (e) {
    return { ok: false, changes: [], note: `what the package would hold could not be read: ${said(e)}` };
  }
}

export const packageDeploy = {
  name: "package",
  rehearsal: false,
  deploy: (r: DeployRequest) => put(r, "deploy"),
  rollback: (r: DeployRequest) => put(r, "rollback"),
  plan,
};
