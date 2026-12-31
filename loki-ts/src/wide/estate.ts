// What version each repository is on, read from its own files with the path that proves each fact. No network, no model. New file: nothing owns this.
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { listRepoFiles } from "../engine10/repomap.ts";
import { excludedPaths } from "../project_model/linguist.ts";
import { takeInventory } from "../transform/inventory.ts";

export interface EstateFact { key: string; value: string; evidence: string }

const line = (t: string): string => t.split("\n").map((l) => l.trim()).find((l) => l !== "" && !l.startsWith("#")) ?? "";
const first = (re: RegExp) => (t: string): string => re.exec(t)?.[1]?.trim() ?? "";
const jsonAt = (t: string, a: string, b: string): string => {
  try {
    const v = (JSON.parse(t) as Record<string, Record<string, unknown> | undefined>)[a]?.[b];
    return typeof v === "string" ? v : "";
  } catch { return ""; }
};

// A table because no file says which runtime it pins: each ecosystem has its own name and form for it. Version files come before manifests, so they win.
const RUNTIMES: readonly [RegExp, string, (text: string) => string][] = [
  [/^(\.nvmrc|\.node-version)$/, "node", line],
  [/^\.python-version$/, "python", line],
  [/^\.ruby-version$/, "ruby", line],
  [/^\.java-version$/, "java", line],
  [/^\.go-version$/, "go", line],
  [/^rust-toolchain(\.toml)?$/, "rust", (t) => first(/channel\s*=\s*["']([^"']+)/)(t) || line(t)],
];
// Read after .tool-versions: a manifest states a range that is allowed, not the version pinned.
const MANIFEST_RUNTIMES: typeof RUNTIMES = [
  [/^package\.json$/, "node", (t) => jsonAt(t, "engines", "node")],
  [/^pyproject\.toml$/, "python", first(/^requires-python\s*=\s*["']([^"']+)/m)],
  [/^go\.mod$/, "go", first(/^go\s+(\d[\w.]*)/m)],
  [/^global\.json$/, "dotnet", (t) => jsonAt(t, "sdk", "version")],
  [/^sfdx-project\.json$/, "salesforce-api", first(/"sourceApiVersion"\s*:\s*"([\d.]+)"/)],
];
const TOOL_NAME: Record<string, string> = { nodejs: "node", golang: "go" };

export function estateOf(repoDir: string): EstateFact[] {
  const all = listRepoFiles(repoDir, Infinity).files;
  const skip = excludedPaths(repoDir, all);
  // Nearest the root first: one row per key, and the root's answer is the repository's.
  const depth = (p: string): number => p.split("/").length;
  const files = all.filter((f) => !skip.has(f)).sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
  const out = new Map<string, EstateFact>();
  const add = (key: string, value: string, evidence: string): void => {
    if (!out.has(key)) out.set(key, { key, value: value || "not stated", evidence });
  };
  const read = (rel: string): string => {
    try {
      return statSync(join(repoDir, rel)).size > 2_000_000 ? "" : readFileSync(join(repoDir, rel), "utf8");
    } catch { return ""; }
  };
  const runtimes = (table: typeof RUNTIMES): void => {
    for (const [re, name, of] of table) {
      for (const f of files.filter((x) => re.test(basename(x)))) {
        const v = of(read(f));
        if (v) add(`runtime:${name}`, v, f);
      }
    }
  };
  runtimes(RUNTIMES);
  for (const f of files.filter((x) => basename(x) === ".tool-versions")) {
    for (const m of read(f).matchAll(/^([\w-]+)[ \t]+([^\s#]+)/gm)) add(`runtime:${TOOL_NAME[m[1]!] ?? m[1]!}`, m[2]!, f);
  }
  runtimes(MANIFEST_RUNTIMES);
  for (const f of files.filter((x) => /^(Dockerfile([.-].*)?|.*\.Dockerfile)$/i.test(basename(x)))) {
    const stages = new Set<string>();
    for (const m of read(f).matchAll(/^FROM[ \t]+(?:--\S+[ \t]+)*(\S+)(?:[ \t]+AS[ \t]+(\S+))?/gim)) {
      const image = m[1]!;
      if (m[2]) stages.add(m[2].toLowerCase());
      if (image === "scratch" || stages.has(image.toLowerCase())) continue;
      const [ref = ""] = image.split("@");
      const colon = ref.lastIndexOf(":");
      const tagged = colon > ref.lastIndexOf("/");
      add(`image:${tagged ? ref.slice(0, colon) : ref}`, tagged ? ref.slice(colon + 1) : "", f);
    }
  }
  const inventory = takeInventory(repoDir, "");
  for (const d of inventory.dependencies) add(`library:${d.ecosystem}:${d.name}`, d.version, d.declared_in);
  // What the inventory could not read, carried to the Hub so it is said there. Vendored files and links between files say nothing about a version.
  const unread = inventory.not_read.filter((x) => !/^(\d+ vendored|links between |Java classes )/.test(x));
  if (unread.length) add("repo:not-read", String(unread.length), unread.join("; "));
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}
