// Reader of Salesforce projects in the source layout (sfdx-project.json). Static, no network.
//
// Ids: apex:Name, trigger:Name, flow:Name, object:Name, validation:Object.Rule,
// permissionset:Name, lwc:name, aura:Name. A field is `${EstateField.unit}.${name}`
// (object:Account.Name). Ids of standard objects and fields can be link targets
// without a unit, because the project holds no file for them.
// "runs" goes from an object to what runs when one of its records is saved.
// Permission sets "include" what they grant access to.
import { readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { EstateFacts, EstateLink, EstateReader } from "./types.ts";

// ---------------------------------------------------------------- XML

interface Xml { tag: string; line: number; text: string; kids: Xml[] }

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|\w{1,8});/g, (all, e: string) => {
    if (e[0] !== "#") return ENTITIES[e] ?? all;
    const code = e[1] === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });

function parseXml(src: string): Xml {
  const root: Xml = { tag: "", line: 1, text: "", kids: [] };
  const stack: Xml[] = [root];
  let i = 0;
  let line = 1;
  let counted = 0;
  const lineAt = (pos: number): number => {
    for (; counted < pos; counted++) if (src.charCodeAt(counted) === 10) line++;
    return line;
  };
  const skipTo = (end: string, from: number): number => {
    const at = src.indexOf(end, from);
    if (at < 0) throw new Error(`XML has no closing ${end}`);
    return at + end.length;
  };
  while (i < src.length) {
    const top = stack[stack.length - 1]!;
    if (src[i] !== "<") {
      let end = src.indexOf("<", i);
      if (end < 0) end = src.length;
      const t = src.slice(i, end).trim();
      if (t) top.text += unescapeXml(t);
      i = end;
    } else if (src.startsWith("<!--", i)) {
      i = skipTo("-->", i + 4);
    } else if (src.startsWith("<![CDATA[", i)) {
      const end = skipTo("]]>", i + 9);
      top.text += src.slice(i + 9, end - 3);
      i = end;
    } else if (src[i + 1] === "?" || src[i + 1] === "!") {
      i = skipTo(">", i + 2);
    } else {
      let j = i + 1;
      let quote = "";
      for (; j < src.length; j++) {
        const c = src[j]!;
        if (quote) { if (c === quote) quote = ""; }
        else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= src.length) throw new Error("XML tag is not closed");
      const body = src.slice(i + 1, j);
      if (body[0] === "/") {
        if (stack.length === 1 || body.slice(1).trim() !== top.tag) throw new Error(`XML closing tag ${body} does not match`);
        stack.pop();
      } else {
        const node: Xml = { tag: /^[^\s/]*/.exec(body)![0], line: lineAt(i), text: "", kids: [] };
        top.kids.push(node);
        if (!body.endsWith("/")) stack.push(node);
      }
      i = j + 1;
    }
  }
  const doc = root.kids[0];
  if (stack.length !== 1 || !doc) throw new Error("XML is incomplete");
  return doc;
}

const kids = (n: Xml | undefined, tag: string): Xml[] => (n ? n.kids.filter((k) => k.tag === tag) : []);
const kid = (n: Xml | undefined, tag: string): Xml | undefined => n?.kids.find((k) => k.tag === tag);
const val = (n: Xml | undefined, tag: string): string => kid(n, tag)?.text ?? "";
function walk(n: Xml, visit: (node: Xml, parent: Xml) => void): void {
  const stack: [Xml, Xml][] = [[n, n]];
  while (stack.length) {
    const [node, parent] = stack.pop()!;
    visit(node, parent);
    for (let i = node.kids.length - 1; i >= 0; i--) stack.push([node.kids[i]!, node]);
  }
}

// ---------------------------------------------------------------- Apex tokens

interface Tok { k: "id" | "str" | "num" | "p" | "eof"; v: string; l: string; line: number }
const EOF_TOK: Tok = { k: "eof", v: "", l: "", line: 0 };
const TOKEN = /(\s+)|(\/\/[^\n]*)|(\/\*[\s\S]*?(?:\*\/|$))|('(?:[^'\\\n]+|\\.)*'?)|([A-Za-z_]\w*)|(\d[\w.]*)|(\?\.|==|!=|<=|>=|\+=|-=|\*=|\/=|\+\+|--|&&|\|\||=>|[^\s])/y;

function tokenize(src: string, line = 1): Tok[] {
  const out: Tok[] = [];
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(src); m; m = TOKEN.exec(src)) {
    const [all, , , , str, id, num, punct] = m;
    if (str !== undefined) {
      const v = str.slice(1, str.length > 1 && str.endsWith("'") ? -1 : undefined).replace(/\\(.)/g, "$1");
      out.push({ k: "str", v, l: v.toLowerCase(), line });
    } else if (id !== undefined) out.push({ k: "id", v: id, l: id.toLowerCase(), line });
    else if (num !== undefined) out.push({ k: "num", v: num, l: num, line });
    else if (punct !== undefined) {
      const p = punct === "?." ? "." : punct;
      out.push({ k: "p", v: p, l: p, line });
    }
    for (let i = all.indexOf("\n"); i >= 0; i = all.indexOf("\n", i + 1)) line++;
  }
  return out;
}

/** match[i] is the index of the bracket paired with token i, or -1. */
function pairBrackets(t: Tok[]): { match: Int32Array; balanced: boolean } {
  const match = new Int32Array(t.length).fill(-1);
  const open: number[] = [];
  let balanced = true;
  t.forEach((tok, i) => {
    if (tok.k !== "p") return;
    if (tok.v === "(" || tok.v === "[" || tok.v === "{") open.push(i);
    else if (tok.v === ")" || tok.v === "]" || tok.v === "}") {
      const j = open.pop();
      if (j === undefined || "([{".indexOf(t[j]!.v) !== ")]}".indexOf(tok.v)) balanced = false;
      else { match[i] = j; match[j] = i; }
    }
  });
  return { match, balanced: balanced && open.length === 0 };
}

const words = (s: string): Set<string> => new Set(s.split(" "));
const STANDARD_OBJECTS = new Map(
  ("Account AccountContactRelation Asset Attachment Campaign CampaignMember Case CaseComment Contact ContentDocument " +
    "ContentDocumentLink ContentVersion Contract Document EmailMessage EmailTemplate Entitlement Event FeedItem Group " +
    "GroupMember Idea Lead Note Opportunity OpportunityContactRole OpportunityLineItem Order OrderItem Organization " +
    "PermissionSet PermissionSetAssignment PricebookEntry Pricebook2 Product2 Profile Quote QuoteLineItem RecordType " +
    "ServiceContract Solution Task Topic User UserRole WorkOrder WorkOrderLineItem").split(" ").map((n) => [n.toLowerCase(), n] as const),
);
const NOT_A_TYPE = words("return new else insert update delete upsert undelete merge throw instanceof public private protected global static final virtual abstract override transient testmethod with without inherited sharing class interface enum extends implements if for while do try catch finally break continue this super null true false get set on trigger switch when");
const DML = words("insert update upsert delete undelete merge");
const QUERY_METHODS = words("query querywithbinds countquery countquerywithbinds getquerylocator getquerylocatorwithbinds getcursor getcursorwithbinds");
const SOQL_WORDS = words("select from where and or not like in includes excludes order by group having limit offset asc desc nulls first last for view reference update tracking viewstat with security_enforced user_mode system_mode data category all rows rollup cube null true false above below at above_or_below using scope typeof when then else end");

interface VType { t: string; many: "" | "list" | "map" }

// ---------------------------------------------------------------- reader

type Kind = EstateLink["kind"];

const META = /^(.*?)\.([A-Za-z]+)-meta\.xml$/;
// These run when a record is saved; say so, so that the save picture is not taken as complete.
const SAVE_TIME = words("workflow approvalProcess assignmentRules autoResponseRules escalationRules duplicateRule matchingRule entitlementProcess");
const COMPANION = words("cls trigger js cmp app evt intf design auradoc tokens");

function read(rootDir: string, files: readonly string[]): EstateFacts {
  const facts: EstateFacts = { units: [], links: [], fields: [], unread: [] };
  const seenLinks = new Set<string>();
  const seenUnread = new Set<string>();
  const units = new Set<string>();

  const unread = (file: string, line: number | null, why: string): void => {
    const key = `${file}\0${line}\0${why}`;
    if (!seenUnread.has(key)) { seenUnread.add(key); facts.unread.push({ file, line, why }); }
  };
  const link = (from: string, to: string, kind: Kind, file: string, line: number, certain = true): void => {
    if (from === to) return;
    const key = `${from}\0${to}\0${kind}\0${file}\0${line}\0${certain}`;
    if (!seenLinks.has(key)) { seenLinks.add(key); facts.links.push({ from, to, kind, file, line, certain }); }
  };
  const unit = (id: string, kind: string, name: string, file: string, line: number): boolean => {
    if (units.has(id)) { unread(file, line, `second definition of ${id}; only the first is listed as a unit`); return false; }
    units.add(id);
    facts.units.push({ id, kind, name, file, line });
    return true;
  };

  let realRoot = resolve(rootDir);
  try { realRoot = realpathSync(realRoot); } catch { /* each file read reports its own failure */ }
  const load = (file: string): string | null => {
    try {
      const real = realpathSync(resolve(rootDir, file));
      if (!real.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) {
        unread(file, null, "resolves outside the project root");
        return null;
      }
      const bytes = readFileSync(real);
      const bom = bytes.length > 1 ? bytes.readUInt16BE(0) : 0;
      // Windows tools write UTF-16; read as UTF-8 it would yield no names and no error.
      const text = bom === 0xfffe ? bytes.toString("utf16le") : bom === 0xfeff ? bytes.swap16().toString("utf16le") : bytes.toString("utf8");
      if (text.includes("\0")) {
        unread(file, null, "holds NUL characters; not UTF-8, or UTF-16 without a byte order mark");
        return null;
      }
      return text.replace(/^\uFEFF/, "");
    } catch (e) {
      unread(file, null, `cannot be opened: ${(e as Error).message}`);
      return null;
    }
  };

  // ---- project layout
  const norm = files.map((f) => [f, f.replace(/\\/g, "/").replace(/^\.\//, "")] as const)
    .filter(([, p]) => !/(^|\/)(node_modules|\.sfdx|\.sf|\.git)\//.test(p))
    .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const dirs: string[] = [];
  let namespace = "";
  for (const [file, p] of norm) {
    if (p !== "sfdx-project.json" && !p.endsWith("/sfdx-project.json")) continue;
    const base = p.slice(0, -"sfdx-project.json".length);
    const src = load(file);
    if (src === null) continue;
    try {
      const json = JSON.parse(src) as { namespace?: unknown; packageDirectories?: { path?: unknown; dependencies?: { package?: unknown }[] }[] };
      if (typeof json.namespace === "string") namespace ||= json.namespace;
      for (const d of json.packageDirectories ?? []) {
        if (typeof d.path === "string") {
          const rel = d.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
          dirs.push(rel === "" || rel === "." ? base : `${base}${rel}/`);
        }
        for (const dep of d.dependencies ?? []) unread(file, null, `package dependency ${String(dep.package)}: its code and metadata are not in the project`);
      }
    } catch (e) {
      unread(file, null, `sfdx-project.json cannot be parsed: ${(e as Error).message}`);
      dirs.push(base);
    }
  }
  const inProject = norm.filter(([, p]) => {
    if (dirs.length === 0 || dirs.some((d) => p.startsWith(d))) return true;
    const type = META.exec(p)?.[2];
    const bundleFile = /(^|\/)(lwc|aura)\/[^/]+\/(?!.*__tests__\/).*\.(js|ts|html|cmp|app|evt|intf)$/.test(p);
    if (/\.(cls|trigger)$/.test(p) || bundleFile || (type && !COMPANION.has(type))) unread(p, null, "outside the packageDirectories of sfdx-project.json");
    return false;
  });

  // ---- names, so that references resolve whatever the file order and letter case
  const own = namespace.toLowerCase() + "__";
  const local = (n: string): string => (namespace && n.toLowerCase().startsWith(own) ? n.slice(own.length) : n);
  const classes = new Map<string, string>();
  const flows = new Map<string, string>();
  const lwcs = new Map<string, string>();
  const auras = new Map<string, string>();
  const objects = new Map<string, string>();
  const fieldNames = new Map<string, string>();
  const lookups = new Map<string, string>(); // obj.field (lower) -> target object
  const children = new Map<string, string>(); // parent.relationship (lower) -> child object
  const installed = new Set<string>();

  const objName = (raw: string): string => {
    const n = local(raw);
    const l = n.toLowerCase();
    let found = objects.get(l);
    if (!found) { found = STANDARD_OBJECTS.get(l) ?? n; objects.set(l, found); }
    return found;
  };
  const isObject = (n: string): boolean => {
    const l = local(n).toLowerCase();
    return objects.has(l) || STANDARD_OBJECTS.has(l) || /__(c|mdt|e|b|x|share|history)$/.test(l);
  };
  const objId = (o: string): string => `object:${objName(o)}`;
  const fieldId = (o: string, f: string): string => {
    const obj = objName(o);
    const name = local(f);
    const key = `${obj}.${name}`.toLowerCase();
    let found = fieldNames.get(key);
    if (!found) { found = name; fieldNames.set(key, found); }
    return `object:${obj}.${found}`;
  };

  const namespaced = (name: string, file: string, line: number): void => {
    const m = /^([A-Za-z][A-Za-z0-9]{0,14})__(?!(?:c|r|mdt|e|b|x|pc|pr|s|kav|ka|share|history|latitude__s|longitude__s)$)\w/i.exec(name);
    if (!m) return;
    const ns = m[1]!;
    // Name__c is a custom name; ns__Name__c and ns__ClassName are packaged ones.
    const rest = name.slice(ns.length + 2);
    if (ns.toLowerCase() === namespace.toLowerCase()) return;
    if (!installed.has(ns.toLowerCase()) && !/__(c|r|mdt|e|b|x)$/i.test(rest)) return;
    unread(file, line, `managed package ${ns}: its code and metadata are not in the project`);
  };

  interface Src { file: string; path: string; name: string }
  const apex: (Src & { trigger: boolean })[] = [];
  const flowFiles: Src[] = [];
  const validations: (Src & { object: string })[] = [];
  const formulas: { id: string; object: string; file: string; line: number; text: string; summary: Xml | null }[] = [];
  const permsets: Src[] = [];
  const bundles: (Src & { type: "lwc" | "aura" })[] = [];
  const objectUnits = new Map<string, { file: string; line: number; own: boolean }>();
  const triggerActive = new Map<string, boolean>();
  const objectUnit = (name: string, file: string, isOwn: boolean): string => {
    const obj = objName(name);
    const had = objectUnits.get(obj);
    if (!had || (isOwn && !had.own)) objectUnits.set(obj, { file, line: 1, own: isOwn });
    return obj;
  };
  const xml = (file: string): Xml | null => {
    const src = load(file);
    if (src === null) return null;
    try { return parseXml(src); } catch (e) { unread(file, null, (e as Error).message); return null; }
  };

  for (const [file, p] of inProject) {
    const parts = p.split("/");
    const base = parts[parts.length - 1]!;
    const bundleAt = parts.findIndex((x) => x === "lwc" || x === "aura");
    const meta = META.exec(base);
    // A folder of classes or other metadata may also be named aura or lwc.
    const elsewhere = /\.(cls|trigger)$/.test(base) || (meta !== null && !COMPANION.has(meta[2]!));
    if (bundleAt >= 0 && parts.length > bundleAt + 2 && !elsewhere) {
      const type = parts[bundleAt] as "lwc" | "aura";
      const name = parts[bundleAt + 1]!;
      if (parts.includes("__tests__")) continue;
      (type === "lwc" ? lwcs : auras).set(name.toLowerCase(), name);
      bundles.push({ file, path: p, name, type });
      continue;
    }
    if (base.endsWith(".cls") || base.endsWith(".trigger")) {
      const trigger = base.endsWith(".trigger");
      const name = base.slice(0, base.lastIndexOf("."));
      if (!trigger) classes.set(name.toLowerCase(), name);
      apex.push({ file, path: p, name, trigger });
      continue;
    }
    if (!meta) {
      if (/\.(flow|object|permissionset|profile|workflow|page|component)$/.test(base)) unread(file, null, "not in the source layout (metadata API or Visualforce file)");
      continue;
    }
    const name = meta[1]!;
    const type = meta[2]!;
    const parent = parts[parts.length - 3] ?? "";
    if (type === "flow") {
      flows.set(name.toLowerCase(), name);
      flowFiles.push({ file, path: p, name });
    } else if (type === "object") {
      objectUnit(name, file, true);
    } else if (type === "validationRule") {
      validations.push({ file, path: p, name, object: objectUnit(parent, file, false) });
    } else if (type === "field") {
      const obj = objectUnit(parent, file, false);
      const x = xml(file);
      if (!x) continue;
      const id = fieldId(obj, val(x, "fullName") || name);
      const fname = id.slice(id.indexOf(".") + 1);
      const fline = kid(x, "fullName")?.line ?? x.line;
      facts.fields.push({ unit: `object:${obj}`, name: fname, type: val(x, "type") || "standard", offset: null, bytes: null, file, line: fline });
      const target = val(x, "referenceTo");
      if (target) {
        const to = objName(target);
        lookups.set(`${obj}.${fname}`.toLowerCase(), to);
        const rel = val(x, "relationshipName");
        if (rel) children.set(`${to}.${rel}${fname.endsWith("__c") ? "__r" : ""}`.toLowerCase(), obj);
      }
      const formula = kid(x, "formula");
      const summary = val(x, "type") === "Summary" ? x : null;
      if (formula || summary) formulas.push({ id, object: obj, file, line: formula?.line ?? fline, text: formula?.text ?? "", summary });
    } else if (type === "permissionset") {
      permsets.push({ file, path: p, name });
    } else if (type === "installedPackage") {
      installed.add(name.toLowerCase());
      unread(file, null, `managed package ${name}: installed in the org, its code and metadata are not in the project`);
    } else if (type === "trigger") {
      const x = xml(file);
      if (x) triggerActive.set(p.slice(0, -"-meta.xml".length), val(x, "status") !== "Inactive");
    } else if (!COMPANION.has(type)) {
      unread(file, null, SAVE_TIME.has(type)
        ? `${type} is not read, and it can act when a record is saved`
        : `metadata type ${type} is not read`);
    }
  }
  for (const [name, at] of objectUnits) unit(`object:${name}`, "object", name, at.file, at.line);

  // ---- field paths: A__r.B__c, Owner.Name, ...
  const usePath = (from: string, object: string, path: string[], last: Kind, file: string, line: number, certain: boolean): void => {
    let obj = objName(object);
    for (let i = 0; i < path.length; i++) {
      const seg = local(path[i]!);
      namespaced(seg, file, line);
      if (i === path.length - 1) { link(from, fieldId(obj, seg), last, file, line, certain); return; }
      const custom = /__r$/i.test(seg);
      const field = custom ? seg.replace(/__r$/i, "__c") : `${seg}Id`;
      link(from, fieldId(obj, field), "reads", file, line, certain);
      const l = seg.toLowerCase();
      const stated = lookups.get(`${obj}.${field}`.toLowerCase());
      // Owner may be a User or a Group, and no metadata says which.
      if (!stated && l === "owner") certain = false;
      const next = stated ?? (custom ? undefined
        : STANDARD_OBJECTS.get(l) ?? (l === "owner" || l === "createdby" || l === "lastmodifiedby" ? "User" : l === "parent" && /^(account|case|campaign|asset|folder)$/i.test(obj) ? obj : undefined));
      if (!next) { unread(file, line, `target object of relationship ${obj}.${seg} is not known`); return; }
      obj = next;
    }
  };

  // ---- formulas (validation rules, formula fields)
  const formulaReads = (from: string, object: string, text: string, file: string, line: number): void => {
    const re = /(\n)|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\]+|\\.)*"?|'(?:[^'\\]+|\\.)*'?|(\$?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)(\s*\()?/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (m[2] !== undefined && m[3] === undefined) {
        const path = m[2].split(".");
        if (path[0] === "$ObjectType" && path[1] && path[3]) link(from, fieldId(path[1], path[3]), "reads", file, line);
        else if (!m[2].startsWith("$") && !/^(true|false|null)$/i.test(m[2])) usePath(from, object, path, "reads", file, line, true);
      } else {
        for (let i = m[0].indexOf("\n"); i >= 0; i = m[0].indexOf("\n", i + 1)) line++;
      }
    }
  };
  for (const f of formulas) {
    unit(f.id, f.summary ? "rollup" : "formula", f.id.slice("object:".length), f.file, f.line);
    if (!f.summary) formulaReads(f.id, f.object, f.text, f.file, f.line);
    else {
      for (const tag of ["summarizedField", "summaryForeignKey"]) {
        const [o, field] = val(f.summary, tag).split(".");
        if (o && field) link(f.id, fieldId(o, field), "reads", f.file, kid(f.summary, tag)!.line);
      }
      for (const item of kids(f.summary, "summaryFilterItems")) {
        const [o, field] = val(item, "field").split(".");
        if (o && field) link(f.id, fieldId(o, field), "reads", f.file, item.line);
      }
    }
  }
  for (const v of validations) {
    const x = xml(v.file);
    if (!x) continue;
    const id = `validation:${v.object}.${val(x, "fullName") || v.name}`;
    unit(id, "validation-rule", `${v.object}.${val(x, "fullName") || v.name}`, v.file, x.line);
    if (val(x, "active") === "true") link(`object:${v.object}`, id, "runs", v.file, kid(x, "active")!.line);
    const formula = kid(x, "errorConditionFormula");
    if (formula) formulaReads(id, v.object, formula.text, v.file, formula.line);
  }

  // ---- SOQL and SOSL
  const soql = (from: string, t: Tok[], match: Int32Array, start: number, end: number, file: string, certain: boolean): void => {
    const at = (i: number): Tok => t[i] ?? EOF_TOK;
    interface Q { start: number; end: number; parent: string | null }
    const queue: Q[] = [{ start, end, parent: null }];
    const pathAt = (i: number): { path: string[]; next: number } => {
      const path = [at(i).v];
      while (at(i + 1).v === "." && at(i + 2).k === "id") { path.push(at(i + 2).v); i += 2; }
      return { path, next: i + 1 };
    };
    for (let q = queue.pop(); q; q = queue.pop()) {
      let fromAt = -1;
      for (let i = q.start + 1; i < q.end; i++) {
        if (at(i).v === "(" && match[i]! > i) i = match[i]!;
        else if (at(i).l === "from") { fromAt = i; break; }
      }
      if (fromAt < 0 || at(fromAt + 1).k !== "id") { unread(file, at(q.start).line, "query has no readable FROM"); continue; }
      let object = at(fromAt + 1).v;
      namespaced(object, file, at(fromAt + 1).line);
      if (q.parent !== null) {
        // FROM in a child subquery names a relationship, not an object.
        const rel = local(object);
        const child = children.get(`${q.parent}.${rel}`.toLowerCase())
          ?? STANDARD_OBJECTS.get(rel.toLowerCase().replace(/ies$/, "y").replace(/s$/, ""));
        if (!child) { unread(file, at(fromAt).line, `object of child relationship ${q.parent}.${rel} is not known`); continue; }
        object = child;
      }
      object = objName(object);
      link(from, `object:${object}`, "reads", file, at(fromAt + 1).line, certain);
      const alias = at(fromAt + 2).k === "id" && !SOQL_WORDS.has(at(fromAt + 2).l) ? at(fromAt + 2).l : "";
      const field = (path: string[], line: number): void => {
        const head = path[0]!.toLowerCase();
        if (path.length > 1 && (head === alias || head === object.toLowerCase())) path = path.slice(1);
        usePath(from, object, path, "reads", file, line, certain);
      };
      // select list
      let wantField = true;
      for (let i = q.start + 1; i < fromAt; i++) {
        const tok = at(i);
        if (tok.v === ",") wantField = true;
        else if (tok.v === "(" && match[i]! > i) {
          if (at(i + 1).l === "select") { queue.push({ start: i + 1, end: match[i]!, parent: object }); i = match[i]!; }
          else wantField = true;
        } else if (tok.k === "id" && wantField) {
          if (tok.l === "typeof") { unread(file, tok.line, "TYPEOF in a query is not read"); while (i < fromAt && at(i).l !== "end") i++; }
          else if (tok.l === "fields" && at(i + 1).v === "(") { i = Math.max(i + 1, match[i + 1]!); }
          else if (at(i + 1).v !== "(") {
            const p = pathAt(i);
            field(p.path, tok.line);
            i = p.next - 1;
            wantField = false;
          }
        }
      }
      // WHERE, ORDER BY, GROUP BY, HAVING
      let listing = false;
      for (let i = fromAt + 2; i < q.end; i++) {
        const tok = at(i);
        if (tok.v === "(" && at(i + 1).l === "select" && match[i]! > i) { queue.push({ start: i + 1, end: match[i]!, parent: null }); i = match[i]!; continue; }
        if (tok.v === ":") { i = at(i + 1).k === "id" ? pathAt(i + 1).next - 1 : i; continue; }
        if (tok.k !== "id") continue;
        if ((tok.l === "order" || tok.l === "group") && at(i + 1).l === "by") { listing = true; i++; continue; }
        if (tok.l === "limit" || tok.l === "offset" || tok.l === "having" || tok.l === "for") { listing = false; continue; }
        if (SOQL_WORDS.has(tok.l) || at(i + 1).v === "(") continue;
        const p = pathAt(i);
        const next = at(p.next);
        const inFunction = at(i - 1).v === "(" && at(i - 2).k === "id" && !SOQL_WORDS.has(at(i - 2).l);
        if (listing || inFunction || ["=", "!=", "<", ">", "<=", ">="].includes(next.v) || ["like", "in", "includes", "excludes", "not"].includes(next.l)) field(p.path, tok.line);
        i = p.next - 1;
      }
    }
  };
  const sosl = (from: string, t: Tok[], match: Int32Array, start: number, end: number, file: string, certain: boolean): void => {
    let i = start;
    while (i < end && t[i]!.l !== "returning") i++;
    if (i >= end) { unread(file, t[start]!.line, "SOSL without RETURNING: searched objects are not known"); return; }
    for (i++; i < end; i++) {
      const tok = t[i]!;
      if (tok.k !== "id" || (t[i - 1]!.v !== "," && t[i - 1]!.l !== "returning")) continue;
      const object = objName(tok.v);
      link(from, `object:${object}`, "reads", file, tok.line, certain);
      if (t[i + 1]?.v !== "(" || match[i + 1]! < 0) continue;
      const close = match[i + 1]!;
      for (let j = i + 2; j < close; j++) {
        if (t[j]!.k === "id" && (j === i + 2 || t[j - 1]!.v === ",")) link(from, fieldId(object, t[j]!.v), "reads", file, t[j]!.line, certain);
        if (["where", "order", "limit"].includes(t[j]!.l)) break;
      }
      i = close;
    }
  };

  // ---- Apex
  const readApex = (src: Src & { trigger: boolean }): void => {
    const text = load(src.file);
    if (text === null) return;
    const t = tokenize(text);
    const { match, balanced } = pairBrackets(t);
    const file = src.file;
    if (!balanced) unread(file, null, "brackets do not balance; the file may be read only in part");
    const at = (i: number): Tok => t[i] ?? EOF_TOK;
    const me = src.trigger ? `trigger:${src.name}` : `apex:${src.name}`;
    let triggerObject = "";
    if (src.trigger) {
      const k = t.findIndex((x) => x.l === "trigger");
      const events: string[] = [];
      if (k < 0 || at(k + 2).l !== "on" || at(k + 3).k !== "id") unread(file, 1, "trigger header is not readable");
      else {
        triggerObject = objName(at(k + 3).v);
        namespaced(at(k + 3).v, file, at(k + 3).line);
        for (let i = k + 5; i < match[k + 4]!; i++) events.push(at(i).l);
      }
      unit(me, "apex-trigger", src.name, file, at(Math.max(k, 0)).line || 1);
      const saves = events.includes("insert") || events.includes("update");
      if (triggerObject && saves && triggerActive.get(src.path) !== false) link(`object:${triggerObject}`, me, "runs", file, at(k).line);
    } else {
      const k = t.findIndex((x) => x.l === "class" || x.l === "interface" || x.l === "enum");
      const isTest = t.slice(0, Math.max(k, 0)).some((x) => x.l === "istest");
      unit(me, isTest ? "apex-test" : "apex-class", src.name, file, at(Math.max(k, 0)).line || 1);
    }

    const inner = new Set<string>();
    t.forEach((x, i) => { if ((x.l === "class" || x.l === "interface" || x.l === "enum") && at(i + 1).l !== src.name.toLowerCase()) inner.add(at(i + 1).l); });
    const projectClass = (l: string): string | undefined => (inner.has(l) || l === src.name.toLowerCase() ? undefined : classes.get(l));
    const call = (cls: string, line: number, certain = true): void => link(me, `apex:${cls}`, "calls", file, line, certain);

    // Type expression at i: Name(.Name)*(<...>)?([])?
    const typeAt = (i: number, depth = 0): { type: VType; next: number } | null => {
      const first = at(i);
      if (first.k !== "id" || NOT_A_TYPE.has(first.l) || depth > 4) return null;
      let name = first.v;
      let many: VType["many"] = "";
      let j = i + 1;
      while (at(j).v === "." && at(j + 1).k === "id" && j - i < 8) { name = at(j + 1).v; j += 2; }
      if (at(j).v === "<") {
        const container = name.toLowerCase();
        const args: VType[] = [];
        do {
          const a = typeAt(j + 1, depth + 1);
          if (!a) return null;
          args.push(a.type);
          j = a.next;
        } while (at(j).v === "," && args.length < 3);
        if (at(j).v !== ">") return null;
        j++;
        if (container === "list" || container === "set" || container === "iterable") { many = "list"; name = args[0]!.t; }
        else if (container === "map") { many = "map"; name = args[1]?.t ?? ""; }
      }
      if (at(j).v === "[" && at(j + 1).v === "]") { many = "list"; j += 2; }
      return { type: { t: name, many }, next: j };
    };
    const declEnd = words("= ; : , ) {");
    const vars = new Map<string, VType[]>();
    const scopes: string[][] = [[]];
    let pending: string[] = [];
    const bind = (name: string, type: VType, into: string[]): void => {
      let list = vars.get(name);
      if (!list) vars.set(name, (list = []));
      list.push(type);
      into.push(name);
    };
    const drop = (names: string[]): void => { for (const n of names) vars.get(n)?.pop(); };
    const lookup = (name: string): VType | undefined => { const l = vars.get(name); return l?.[l.length - 1]; };
    const declaration = (i: number, into: string[]): void => {
      if (at(i - 1).v === ".") return;
      const d = typeAt(i);
      if (!d) return;
      const name = at(d.next);
      if (name.k !== "id" || NOT_A_TYPE.has(name.l) || !declEnd.has(at(d.next + 1).v)) return;
      bind(name.l, d.type, into);
      for (let j = d.next + 1; at(j).v === "," && at(j + 1).k === "id" && [",", ";", "="].includes(at(j + 2).v); j += 2) bind(at(j + 1).l, d.type, into);
    };
    if (!src.trigger) { // members, which may be declared below their first use
      let braces = 0;
      let parens = 0;
      for (let i = 0; i < t.length; i++) {
        const v = at(i).v;
        if (at(i).k === "p") {
          if (v === "{") braces++; else if (v === "}") braces--; else if (v === "(") parens++; else if (v === ")") parens--;
        } else if (braces === 1 && parens === 0) declaration(i, scopes[0]!);
      }
    }

    const dynamicField = (object: string, kind: Kind, line: number, why: string): void => {
      if (object) link(me, objId(object), kind, file, line, false);
      unread(file, line, why);
    };
    // A value chain starting at a variable, `this.x` or Trigger.new.
    const chain = (i: number): void => {
      let type = lookup(at(i).l);
      let j = i + 1;
      if (at(i).l === "trigger" && at(j).v === "." && ["new", "old", "newmap", "oldmap"].includes(at(j + 1).l)) {
        type = { t: triggerObject, many: at(j + 1).l.endsWith("map") ? "map" : "list" };
        j += 2;
      }
      if (!type) return;
      for (;;) {
        if (type.many) {
          if (at(j).v === "[" && match[j]! > j) { j = match[j]! + 1; type = { t: type.t, many: "" }; continue; }
          if (at(j).v === "." && at(j + 1).l === "get" && at(j + 2).v === "(" && match[j + 2]! > j) { j = match[j + 2]! + 1; type = { t: type.t, many: "" }; continue; }
          return;
        }
        break;
      }
      const cls = projectClass(type.t.toLowerCase());
      if (cls) {
        if (at(j).v === "." && at(j + 1).k === "id" && at(j + 2).v === "(") call(cls, at(j + 1).line);
        return;
      }
      const generic = type.t.toLowerCase() === "sobject";
      if (!generic && !isObject(type.t)) return;
      const object = generic ? "" : type.t;
      const path: string[] = [];
      let line = at(i).line;
      while (at(j).v === "." && at(j + 1).k === "id") {
        const seg = at(j + 1);
        if (at(j + 2).v === "(") {
          if ((seg.l === "get" || seg.l === "put") && path.length === 0) {
            const arg = at(j + 3);
            const kind: Kind = seg.l === "put" ? "writes" : "reads";
            const literal = arg.k === "str" && (at(j + 4).v === ")" || at(j + 4).v === ",");
            if (literal && object) link(me, fieldId(object, arg.v), kind, file, seg.line);
            else dynamicField(object, kind, seg.line, `field named at run time in ${seg.l}() on ${object || "SObject"}`);
          }
          break;
        }
        path.push(seg.v);
        line = seg.line;
        j += 2;
      }
      if (!path.length) return;
      if (!object) { unread(file, line, "field read through a generic SObject"); return; }
      const after = at(j).v;
      const compound = ["+=", "-=", "*=", "/=", "++", "--"].includes(after) || ["++", "--"].includes(at(i - 1).v);
      if (after === "=" || compound) usePath(me, object, path, "writes", file, line, true);
      if (after !== "=") usePath(me, object, path, "reads", file, line, true);
    };

    const dmlTarget = (i: number): string => {
      const tok = at(i);
      if (tok.l === "new") {
        const d = typeAt(i + 1);
        return d && isObject(d.type.t) ? d.type.t : "";
      }
      if (tok.v === "[") {
        for (let j = i + 1; j < match[i]!; j++) {
          if (at(j).v === "(" && match[j]! > j) j = match[j]!;
          else if (at(j).l === "from") return at(j + 1).v;
        }
        return "";
      }
      if (tok.l === "trigger" && at(i + 1).v === ".") return triggerObject;
      const type = lookup(tok.l === "this" && at(i + 1).v === "." ? at(i + 2).l : tok.l);
      return type && isObject(type.t) ? type.t : "";
    };
    const dml = (verb: string, i: number, line: number): void => {
      const object = dmlTarget(i);
      if (object) link(me, objId(object), "writes", file, line);
      else unread(file, line, `${verb}: the object type of the records is not resolved`);
    };

    const flowCall = (name: string, namespaceName: string, line: number): void => {
      if (namespaceName && namespaceName.toLowerCase() !== namespace.toLowerCase()) {
        unread(file, line, `managed package ${namespaceName}: its code and metadata are not in the project`);
        return;
      }
      namespaced(name, file, line);
      const n = local(name);
      link(me, `flow:${flows.get(n.toLowerCase()) ?? n}`, "calls", file, line);
    };
    const createInterview = (open: number): void => { // (name, params) or (namespace, name, params)
      const close = match[open]!;
      const args: Tok[][] = [[]];
      for (let j = open + 1; j < close; j++) {
        if (at(j).v === ",") { args.push([]); continue; }
        args[args.length - 1]!.push(at(j));
        if (match[j]! > j) j = match[j]!;
      }
      const literal = (a: Tok[] | undefined): string | undefined => (a?.length === 1 && a[0]!.k === "str" ? a[0]!.v : undefined);
      const name = literal(args[args.length - 2]);
      const ns = args.length === 3 ? literal(args[0]) : "";
      if (name === undefined || ns === undefined) unread(file, at(open).line, "Flow.Interview.createInterview with a flow not known before run time");
      else flowCall(name, ns, at(open).line);
    };
    // Config__c.getOrgDefaults().Enabled__c, Rule__mdt.getAll().get(key).Value__c
    const settingAccess = (i: number): void => {
      const object = at(i).v;
      const method = at(i + 2).l;
      link(me, objId(object), "reads", file, at(i).line);
      let j = match[i + 3]! + 1;
      if (j <= 0) return;
      if (method === "getall") {
        if (at(j).v === "." && ["get", "values"].includes(at(j + 1).l) && at(j + 2).v === "(" && match[j + 2]! > j) j = match[j + 2]! + 1;
        if (at(j).v === "[" && match[j]! > j) j = match[j]! + 1;
      }
      const path: string[] = [];
      let line = at(j).line;
      while (at(j).v === "." && at(j + 1).k === "id") {
        const seg = at(j + 1);
        if (at(j + 2).v === "(") {
          if (seg.l === "get" && !path.length) {
            const arg = at(j + 3);
            if (arg.k === "str" && at(j + 4).v === ")") link(me, fieldId(object, arg.v), "reads", file, seg.line);
            else dynamicField(object, "reads", seg.line, `field named at run time in get() on ${object}`);
          }
          break;
        }
        path.push(seg.v);
        line = seg.line;
        j += 2;
      }
      if (path.length) usePath(me, object, path, at(j).v === "=" ? "writes" : "reads", file, line, true);
    };

    const constructor = (i: number): void => { // i is `new`
      if (at(i + 1).l === "flow" && at(i + 2).v === "." && at(i + 3).l === "interview" && at(i + 4).v === "." && at(i + 5).k === "id") {
        const qualified = at(i + 6).v === "." && at(i + 7).k === "id";
        flowCall(at(qualified ? i + 7 : i + 5).v, qualified ? at(i + 5).v : "", at(i).line);
        return;
      }
      const d = typeAt(i + 1);
      if (!d) return;
      const cls = projectClass(d.type.t.toLowerCase());
      if (cls) { if (!d.type.many) call(cls, at(i).line); return; }
      if (d.type.many || at(d.next).v !== "(" || !isObject(d.type.t)) return;
      namespaced(d.type.t, file, at(i).line);
      const close = match[d.next]!;
      for (let j = d.next + 1; j < close; j++) {
        if (match[j]! > j) j = match[j]!;
        else if (at(j).k === "id" && at(j + 1).v === "=" && (at(j - 1).v === "(" || at(j - 1).v === ",")) link(me, fieldId(d.type.t, at(j).v), "writes", file, at(j).line);
      }
    };

    const dynamicQuery = (i: number, search: boolean): void => { // i is the "(" of the call
      const close = match[i]!;
      let text = "";
      let whole = true;
      let j = i + 1;
      for (; j < close && at(j).v !== ","; j++) {
        if (at(j).k === "str") text += at(j).v;
        else if (at(j).v !== "+") { whole = false; text += " ? "; if (match[j]! > j) j = match[j]!; }
      }
      const line = at(i).line;
      if (!whole) unread(file, line, "dynamic query built at run time; only its literal parts are read");
      const q = tokenize(text).map((x) => ({ ...x, line }));
      const paired = pairBrackets(q).match;
      if (search && q[0]?.l === "find") sosl(me, q, paired, 0, q.length, file, false);
      else if (q[0]?.l === "select") soql(me, q, paired, 0, q.length, file, false);
    };

    const handle = (i: number): void => {
      const tok = at(i);
      const prev = at(i - 1);
      const next = at(i + 1);
      if (tok.k !== "id") return;
      if (tok.v.includes("__")) namespaced(tok.v, file, tok.line);
      if (prev.v === ".") return;
      if (installed.has(tok.l) && next.v === "." && !lookup(tok.l)) unread(file, tok.line, `managed package ${tok.v}: its code and metadata are not in the project`);
      if (tok.l === "new") { constructor(i); return; }
      if (tok.l === "extends" || tok.l === "implements") {
        for (let j = i + 1; at(j).k === "id"; j++) {
          const cls = projectClass(at(j).l);
          if (cls) link(me, `apex:${cls}`, "includes", file, at(j).line);
          const d = typeAt(j);
          j = d ? d.next : j + 1;
          if (at(j).v !== ",") break;
        }
        return;
      }
      if (DML.has(tok.l) && (i === 0 || ["{", "}", ";", ")"].includes(prev.v) || prev.l === "else") && (next.k === "id" || next.v === "[")) {
        let j = i + 1;
        if (next.l === "as") j += 2;
        dml(tok.l, j, tok.line);
        return;
      }
      if (tok.l === "flow" && next.v === "." && at(i + 2).l === "interview" && at(i + 3).v === "." && at(i + 4).l === "createinterview" && at(i + 5).v === "(" && match[i + 5]! > i) {
        createInterview(i + 5);
        return;
      }
      if (/__(c|mdt)$/.test(tok.l) && next.v === "." && ["getinstance", "getorgdefaults", "getvalues", "getall"].includes(at(i + 2).l) && at(i + 3).v === "(" && !lookup(tok.l) && !projectClass(tok.l)) {
        settingAccess(i);
        return;
      }
      if (next.v === "." && at(i + 2).k === "id" && at(i + 3).v === "(" && !lookup(tok.l)) {
        const method = at(i + 2).l;
        if ((tok.l === "database" && QUERY_METHODS.has(method)) || (tok.l === "search" && method === "query")) {
          if (at(i + 4).v !== "[") dynamicQuery(i + 3, tok.l === "search" || method === "query");
        } else if (tok.l === "database" && (DML.has(method.replace(/(immediate|async)$/, "")) || method === "convertlead")) {
          if (method === "convertlead") unread(file, tok.line, "Database.convertLead: the records written are not resolved");
          else dml(`Database.${method}`, i + 4, tok.line);
        } else if (tok.l === "eventbus" && method === "publish") dml("EventBus.publish", i + 4, tok.line);
        else if (tok.l === "type" && method === "forname") {
          const close = match[i + 3]!;
          const last = at(close - 1);
          const cls = last.k === "str" ? projectClass(last.l) : undefined;
          if (cls) call(cls, tok.line, false);
          else unread(file, tok.line, "reflection: Type.forName with a class not known before run time");
        }
      }
      const variable = lookup(tok.l);
      if (variable || tok.l === "trigger") { chain(i); return; }
      if (tok.l === "this" && next.v === "." && lookup(at(i + 2).l) && at(i + 3).v !== "(") { chain(i + 2); return; }
      const cls = projectClass(tok.l);
      if (cls && next.v === ".") call(cls, tok.line);
    };

    for (let i = 0; i < t.length; i++) {
      const tok = at(i);
      if (tok.k === "p") {
        if (tok.v === "{") { scopes.push(pending); pending = []; }
        else if (tok.v === "}") { if (scopes.length > 1) drop(scopes.pop()!); }
        else if (tok.v === ";") { if (pending.length) { drop(pending); pending = []; } }
        else if (tok.v === "[" && (at(i + 1).l === "select" || at(i + 1).l === "find") && match[i]! > i) {
          const close = match[i]!;
          if (at(i + 1).l === "select") soql(me, t, match, i + 1, close, file, true);
          else sosl(me, t, match, i + 1, close, file, true);
          for (let j = i + 1; j < close; j++) { // bind expressions are still Apex
            if (at(j).v !== ":") continue;
            handle(++j);
            while (at(j + 1).v === "." && at(j + 2).k === "id") j += 2;
            if (at(j + 1).v === "(") for (const end = match[j + 1]!; j < end; j++) handle(j + 1);
          }
          i = close;
        }
        continue;
      }
      // Parameters and for/catch variables belong to the block that follows.
      const d = typeAt(i);
      if (d && at(d.next).k === "id") {
        const after = at(d.next + 1).v;
        const param = after === ")" || after === ":" || at(i - 1).v === "(" || (at(i - 1).v === "," && after === ",");
        declaration(i, param ? pending : scopes[scopes.length - 1]!);
      }
      handle(i);
    }
  };
  for (const a of apex) readApex(a);

  // ---- flows
  const readFlow = (src: Src): void => {
    const x = xml(src.file);
    if (!x) return;
    const file = src.file;
    const me = `flow:${src.name}`;
    unit(me, "flow", src.name, file, x.line);
    const start = kid(x, "start");
    let object = val(start, "object");
    let runsAt = start && kid(start, "object");
    const trigger = val(start, "triggerType");
    let saves = (trigger === "RecordBeforeSave" || trigger === "RecordAfterSave") && val(start, "recordTriggerType") !== "Delete" || trigger === "PlatformEvent";
    if (val(x, "processType") === "Workflow") { // Process Builder
      const meta = kids(x, "processMetadataValues").find((m) => val(m, "name") === "ObjectType");
      object = val(kid(meta, "value"), "stringValue");
      runsAt = meta;
      saves = object !== "";
    }
    if (object) { namespaced(object, file, runsAt!.line); object = objName(object); }
    // Status Draft, Obsolete and InvalidDraft do not run.
    if (object && saves && val(x, "status") === "Active") link(`object:${object}`, me, "runs", file, runsAt!.line);

    const records = new Map<string, string>(); // variable or element name -> object
    if (object) { records.set("$Record", object); records.set("$Record__Prior", object); }
    for (const v of kids(x, "variables")) if (val(v, "objectType")) records.set(val(v, "name"), val(v, "objectType"));
    for (const tag of ["recordLookups", "recordCreates"]) for (const e of kids(x, tag)) if (val(e, "object")) records.set(val(e, "name"), val(e, "object"));
    for (const e of kids(x, "loops")) {
      const o = records.get(val(e, "collectionReference"));
      if (o) records.set(val(e, "name"), o);
    }
    const ref = (text: string, kind: Kind, line: number): void => {
      const path = text.split(".");
      const o = records.get(path[0]!);
      if (o && path.length > 1) usePath(me, o, path.slice(1), kind, file, line, true);
    };

    for (const a of kids(x, "assignments")) for (const item of kids(a, "assignmentItems")) {
      const to = kid(item, "assignToReference");
      if (!to) continue;
      ref(to.text, "writes", to.line);
      if (val(item, "operator") !== "Assign") ref(to.text, "reads", to.line);
    }
    walk(x, (n) => {
      if (!n.text) return;
      if (/^(elementReference|leftValueReference|collectionReference)$/.test(n.tag)) ref(n.text, "reads", n.line);
      else if (n.text.includes("{!")) for (const m of n.text.matchAll(/\{!\s*([$\w.]+)\s*\}/g)) ref(m[1]!, "reads", n.line);
      else if (/^(expression|filterFormula|formula)$/.test(n.tag)) for (const m of n.text.matchAll(/(\$Record(?:__Prior)?(?:\.\w+)+)/g)) ref(m[1]!, "reads", n.line);
    });

    const columns = (e: Xml, o: string, tag: string, kind: Kind): void => {
      for (const f of kids(e, tag)) {
        const field = kid(f, "field");
        if (field && o) usePath(me, o, field.text.split("."), kind, file, field.line, true);
      }
    };
    if (start && object) columns(start, object, "filters", "reads");
    for (const tag of ["recordLookups", "recordCreates", "recordUpdates", "recordDeletes", "dynamicChoiceSets"]) {
      for (const e of kids(x, tag)) {
        const input = val(e, "inputReference");
        const raw = val(e, "object") || records.get(input.split(".")[0]!) || "";
        const writes = tag === "recordCreates" || tag === "recordUpdates" || tag === "recordDeletes";
        if (!raw) {
          if (writes || tag === "recordLookups") unread(file, e.line, `${tag} ${val(e, "name")}: the object is not resolved`);
          continue;
        }
        namespaced(raw, file, e.line);
        const o = objName(raw);
        link(me, `object:${o}`, writes ? "writes" : "reads", file, e.line);
        columns(e, o, "filters", "reads");
        columns(e, o, "inputAssignments", "writes");
        columns(e, o, "outputAssignments", "reads");
        for (const f of [...kids(e, "queriedFields"), ...kids(e, "sortField"), ...kids(e, "displayField"), ...kids(e, "valueField")]) usePath(me, o, f.text.split("."), "reads", file, f.line, true);
      }
    }

    const toClass = (name: string, line: number): void => {
      namespaced(name, file, line);
      const n = local(name);
      link(me, `apex:${classes.get(n.toLowerCase()) ?? n}`, "calls", file, line);
    };
    walk(x, (n) => {
      if (n.tag === "subflows") {
        const f = kid(n, "flowName");
        if (!f) return;
        namespaced(f.text, file, f.line);
        link(me, `flow:${flows.get(local(f.text).toLowerCase()) ?? local(f.text)}`, "calls", file, f.line);
      } else if (n.tag === "actionCalls") {
        const type = val(n, "actionType");
        const name = kid(n, "actionName");
        if (!name) return;
        if (type === "apex") toClass(name.text, name.line);
        else if (type === "flow") link(me, `flow:${flows.get(name.text.toLowerCase()) ?? name.text}`, "calls", file, name.line);
        else if (type === "externalService" || type === "emailAlert") unread(file, name.line, `${type} action ${name.text} is not read`);
        else namespaced(name.text, file, name.line);
      } else if (n.tag === "apexPluginCalls") {
        const c = kid(n, "apexClass");
        if (c) toClass(c.text, c.line);
      } else if (n.tag === "extensionName" && n.text.startsWith("c:")) {
        const c = n.text.slice(2);
        const lwc = lwcs.get(c.toLowerCase());
        link(me, lwc ? `lwc:${lwc}` : `aura:${auras.get(c.toLowerCase()) ?? c}`, "includes", file, n.line);
      }
    });
  };
  for (const f of flowFiles) readFlow(f);

  // ---- permission sets
  for (const p of permsets) {
    const x = xml(p.file);
    if (!x) continue;
    const me = `permissionset:${p.name}`;
    unit(me, "permission-set", p.name, p.file, x.line);
    const grant = (to: string, line: number): void => link(me, to, "includes", p.file, line);
    for (const g of x.kids) {
      if (g.tag === "fieldPermissions" && (val(g, "readable") === "true" || val(g, "editable") === "true")) {
        const [o, f] = val(g, "field").split(".");
        if (o && f) grant(fieldId(o, f), g.line);
      } else if (g.tag === "objectPermissions" && g.kids.some((k) => k.text === "true")) grant(objId(val(g, "object")), g.line);
      else if (g.tag === "classAccesses" && val(g, "enabled") === "true") grant(`apex:${local(val(g, "apexClass"))}`, g.line);
      else if (g.tag === "flowAccesses" && val(g, "enabled") === "true") grant(`flow:${local(val(g, "flow"))}`, g.line);
    }
  }

  // ---- Lightning components
  const blank = (s: string): string => s.replace(/[^\n]/g, "");
  const stripComments = (s: string): string =>
    s.replace(/(\\[\s\S]|"(?:[^"\\\n]+|\\.)*"?|'(?:[^'\\\n]+|\\.)*'?|`(?:[^`\\]+|\\.)*`?)|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
      (all, str: string | undefined) => str ?? blank(all));
  const stripMarkupComments = (s: string): string => s.replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  const each = (text: string, re: RegExp, visit: (m: RegExpExecArray, line: number) => void): void => {
    let line = 1;
    let done = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      for (; done < m.index; done++) if (text.charCodeAt(done) === 10) line++;
      visit(m, line);
    }
  };
  bundles.sort((a, b) => Number(!/\.(js|ts|cmp|app|evt|intf)$/.test(a.path)) - Number(!/\.(js|ts|cmp|app|evt|intf)$/.test(b.path)));
  for (const b of bundles) {
    const markup = /\.(html|cmp|app|evt|intf)$/.test(b.path);
    if (!markup && !/\.(js|ts)$/.test(b.path)) continue;
    const raw = load(b.file);
    if (raw === null) continue;
    const text = markup ? stripMarkupComments(raw) : stripComments(raw);
    const me = `${b.type}:${b.name}`;
    // name.js sorts before name.ts, so a compiled copy stays the unit.
    const main = b.type === "lwc" ? b.path.endsWith(`/${b.name}.js`) || (b.path.endsWith(`/${b.name}.ts`) && !units.has(me)) : /\.(cmp|app|evt|intf)$/.test(b.path);
    if (main) unit(me, b.type === "lwc" ? "lwc" : "aura", b.name, b.file, 1);
    const component = (name: string): string => {
      const l = name.toLowerCase();
      const aura = b.type === "aura" ? auras.get(l) : undefined;
      if (aura) return `aura:${aura}`;
      const lwc = lwcs.get(l);
      return lwc ? `lwc:${lwc}` : `${b.type}:${name}`;
    };
    const apexRef = (spec: string, line: number): void => {
      const parts = spec.split(".");
      if (parts.length > 2) {
        const ns = parts.shift()!;
        if (ns !== namespace) { unread(b.file, line, `managed package ${ns}: its code and metadata are not in the project`); return; }
      }
      link(me, `apex:${classes.get(parts[0]!.toLowerCase()) ?? parts[0]}`, "calls", b.file, line);
    };
    if (!markup) {
      each(text, /(?:\bfrom|\bimport)\s*\(?\s*(['"])([^'"\n]+)\1/g, (m, line) => {
        const spec = m[2]!;
        if (spec.startsWith("@salesforce/apex/")) apexRef(spec.slice("@salesforce/apex/".length), line);
        else if (spec.startsWith("@salesforce/schema/")) {
          const [o, ...path] = spec.slice("@salesforce/schema/".length).split(".");
          namespaced(o!, b.file, line);
          if (path.length) usePath(me, o!, path, "reads", b.file, line, true);
          else link(me, objId(o!), "includes", b.file, line);
        } else if (spec.startsWith("c/")) link(me, component(spec.slice(2)), "calls", b.file, line);
      });
      each(text, /\bimport\s*\(\s*(?!['"\s])/g, (_, line) => unread(b.file, line, "module named at run time in import()"));
      each(text, /\b(createRecord|updateRecord|deleteRecord)\s*\(/g, (m, line) => unread(b.file, line, `${m[1]}: the object and fields written are not resolved`));
      if (b.type === "aura") each(text, /\$A\.createComponents?\s*\(\s*\[?\s*\[?\s*(['"])c:(\w+)\1/g, (m, line) => link(me, component(m[2]!), "includes", b.file, line, false));
      continue;
    }
    let formObject = "";
    each(text, /<\/?([\w-]+)(?::([\w-]+))?((?:"[^"]*"|'[^']*'|[^'"<>])*)>/g, (m, line) => {
      const [whole, head, tail, attrs = ""] = m;
      if (whole.startsWith("</")) {
        if (/record-?(edit-?|view-?)?form$/i.test(tail ?? head!)) formObject = "";
        return;
      }
      const attr = (name: string): string => new RegExp(`(?:^|\\s)${name}\\s*=\\s*["']([^"']*)["']`).exec(attrs)?.[1] ?? "";
      if (b.type === "lwc") {
        if (head!.startsWith("c-")) link(me, component(head!.slice(2).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())), "includes", b.file, line);
      } else {
        if (head === "c" && tail) link(me, component(tail), "includes", b.file, line);
        else if (tail && installed.has(head!.toLowerCase())) unread(b.file, line, `managed package ${head}: its code and metadata are not in the project`);
        const controller = attr("controller");
        if (controller) {
          // Apex in markup is namespace.Class, never Class.method; "c." is the default namespace.
          const [ns, cls] = controller.split(".");
          if (cls === undefined) apexRef(controller, line);
          else if (ns === "c" || ns!.toLowerCase() === namespace.toLowerCase()) apexRef(cls, line);
          else unread(b.file, line, `managed package ${ns}: its code and metadata are not in the project`);
        }
        const parent = attr("extends") || attr("implements");
        if (parent.startsWith("c:")) link(me, component(parent.slice(2)), "includes", b.file, line);
      }
      const object = attr("object-api-name") || attr("objectApiName");
      if (/^\w+$/.test(object)) formObject = object;
      else if (object || /(?:^|\s)(?:object-api-name|objectApiName)\s*=\s*\{/.test(attrs)) formObject = "";
      const field = attr("field-name") || attr("fieldName");
      if (/^\w+$/.test(field)) {
        if (formObject) usePath(me, formObject, [field], /input/i.test(whole) ? "writes" : "reads", b.file, line, true);
        else unread(b.file, line, `field ${field} on a form whose object is named at run time`);
      }
    });
  }

  return facts;
}

export const reader: EstateReader = {
  kind: "salesforce",
  detects: (files) => files.some((f) => /(^|[\\/])sfdx-project\.json$/.test(f)),
  claims: (file) => /\.(cls|trigger)$|-meta\.xml$|\.(flow|object|permissionset|profile|workflow|page|component)$|(^|\/)sfdx-project\.json$|(^|\/)(lwc|aura)\/.*\.(js|ts|html|cmp|app|evt|intf)$/.test(file),
  read,
};
