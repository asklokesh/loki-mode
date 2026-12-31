// The catalog of outside tool servers: one JSON file per tool in providers/tools/, read at run time, so a new tool is a new file. New file: tool_door.ts
// speaks to one server and nothing lists them. This module opens no connection and holds no key.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../util/paths.ts";

export interface CatalogRow {
  id: string;
  title: string;
  /** May hold {name} places. `address` and `issuer` together name each of `fields`. */
  address: string;
  /** `allowed`, when given, is every value the field takes. A field that ends a host after fixed text needs it. */
  fields: { name: string; label: string; allowed?: string[] }[];
  /** How Loki becomes a client, in the order to try: a client ID metadata document, dynamic registration, a client the customer registered. */
  client: ("document" | "register" | "pasted")[];
  /** May hold {name} places; fill it with issuerOf. */
  issuer: string | null;
  /** The word before a pasted key; null when the server takes no key. */
  key: null | "Bearer" | "Basic" | "Sentry-Bearer";
  /** Sent while writes are off: a header, or a suffix added to the address. */
  read_only: null | { header: [name: string, value: string] } | { suffix: string };
  unattended: { how: "service_key" | "as_person" | "not_possible"; say: string };
  /** What the vendor's administrator does. */
  approve: string;
  notes: string[];
}

const dirOf = (env: NodeJS.ProcessEnv): string => join(env["LOKI_PARTS_ROOT"] || REPO_ROOT, "providers", "tools");
const PLACE = /\{([^{}]*)\}/g;
const VALUE = /^(?!\.+$)[A-Za-z0-9.-]+$/; // dots alone would step out of a path

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const oneOf = (v: unknown, all: readonly string[]): boolean => typeof v === "string" && all.includes(v);
const httpsUrl = (v: string): boolean => {
  try { const u = new URL(v); return u.protocol === "https:" && !u.username && !u.password; } catch { return false; }
};

function readOnlyFits(v: unknown): boolean {
  if (v === null) return true;
  const o = obj(v), keys = Object.keys(o);
  if (keys.length !== 1) return false;
  if (keys[0] === "suffix") return text(o["suffix"]) && !/[\s?#{}]/.test(o["suffix"] as string);
  const h = o["header"];
  return keys[0] === "header" && Array.isArray(h) && h.length === 2 && h.every((x) => text(x) && !/[\r\n]/.test(x));
}

const placesIn = (template: string): string[] => [...template.matchAll(PLACE)].map((m) => m[1]!);

/** The place that ends the host after fixed text ("mcp.{site}"), where a value could pick another domain; null when there is none or the host is one place. */
function openEnd(template: string): string | null {
  const host = template.slice("https://".length).split(/[/?#\\]/)[0]!.replace(/:\d*$/, "").replace(/\.+$/, "");
  const end = /\{([^{}]*)\}$/.exec(host);
  return end && end[0] !== host ? end[1]! : null;
}

/** What does not fit, or null when the file is a row. */
function misfit(j: Record<string, unknown>, id: string): string | null {
  if (j["id"] !== id) return "id is not the file name";
  if (!text(j["title"])) return "title is missing";
  const fields = j["fields"];
  if (!Array.isArray(fields) || !fields.every((f) => text(obj(f)["name"]) && text(obj(f)["label"]))) return "fields must each have a name and a label";
  const listed = fields as CatalogRow["fields"];
  if (!listed.every((f) => f.allowed === undefined || (Array.isArray(f.allowed) && f.allowed.length > 0 && f.allowed.every((v) => text(v) && VALUE.test(v))))) return "allowed is not a list of plain values";
  const names = listed.map((f) => f.name);
  const address = j["address"];
  if (!text(address) || !address.startsWith("https://") || !httpsUrl(address.replace(PLACE, "x"))) return "address is not an https URL";
  const issuer = j["issuer"];
  if (issuer !== null && !(text(issuer) && issuer.startsWith("https://") && httpsUrl(issuer.replace(PLACE, "x")))) return "issuer is not null or an https URL";
  const urls = issuer === null ? [address] : [address, issuer];
  const places = urls.flatMap(placesIn);
  if (places.some((p) => !names.includes(p)) || names.some((n) => !places.includes(n))) return "address, issuer and fields do not name the same places";
  if (urls.map(openEnd).some((p) => p !== null && !listed.find((f) => f.name === p)!.allowed)) return "a field that ends a host needs an allowed list";
  const client = j["client"];
  if (!Array.isArray(client) || client.length === 0 || !client.every((c) => oneOf(c, ["document", "register", "pasted"]))) return "client is not a list of document, register or pasted";
  if (j["key"] !== null && !oneOf(j["key"], ["Bearer", "Basic", "Sentry-Bearer"])) return "key is not null, Bearer, Basic or Sentry-Bearer";
  if (!readOnlyFits(j["read_only"])) return "read_only is not null, a header or a suffix";
  const u = obj(j["unattended"]);
  if (!oneOf(u["how"], ["service_key", "as_person", "not_possible"]) || !text(u["say"])) return "unattended needs how and say";
  if (!text(j["approve"])) return "approve is missing";
  if (!Array.isArray(j["notes"]) || !j["notes"].every(text)) return "notes must be a list of sentences";
  return null;
}

function load(env: NodeJS.ProcessEnv): { rows: CatalogRow[]; problems: string[] } {
  const dir = dirOf(env), rows: CatalogRow[] = [], problems: string[] = [];
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return { rows, problems: ["providers/tools could not be read"] };
  }
  for (const f of files) {
    let why: string | null;
    try {
      const j = obj(JSON.parse(readFileSync(join(dir, f), "utf8")));
      why = misfit(j, f.slice(0, -".json".length));
      if (why === null) rows.push(j as unknown as CatalogRow);
    } catch {
      why = "it could not be read as JSON";
    }
    if (why !== null) problems.push(`providers/tools/${f}: ${why}`);
  }
  return { rows: rows.sort((a, b) => a.title.localeCompare(b.title)), problems };
}

/** The tools Loki can list, by title. A file that does not fit is left out and named by catalogProblems(). */
export const catalog = (env: NodeJS.ProcessEnv = process.env): CatalogRow[] => load(env).rows;
export const catalogProblems = (env: NodeJS.ProcessEnv = process.env): string[] => load(env).problems;

function fill(row: CatalogRow, template: string, fields: Record<string, string>): { url: string } | { no: string } {
  let no: string | null = null;
  const url = template.replace(PLACE, (_, name: string) => {
    const v = Object.hasOwn(fields, name) ? fields[name]! : "";
    const field = row.fields.find((f) => f.name === name);
    const label = field?.label ?? name;
    if (!v) no ??= `${label} is needed.`;
    else if (!VALUE.test(v)) no ??= `${label} may hold only letters, digits, dots and dashes.`;
    else if (field?.allowed && !field.allowed.includes(v)) no ??= `${label} must be one of: ${field.allowed.join(", ")}.`;
    return v;
  });
  if (no) return { no };
  return httpsUrl(url) ? { url } : { no: "This is not an https address." };
}

/** The address with each {name} filled from `fields`, or one sentence that says why not. */
export function addressOf(row: CatalogRow, fields: Record<string, string>): { address: string } | { no: string } {
  const f = fill(row, row.address, fields);
  return "no" in f ? f : { address: f.url };
}

/** The issuer filled the same way; null when the row names none. */
export function issuerOf(row: CatalogRow, fields: Record<string, string>): { issuer: string | null } | { no: string } {
  if (row.issuer === null) return { issuer: null };
  const f = fill(row, row.issuer, fields);
  return "no" in f ? f : { issuer: f.url };
}
