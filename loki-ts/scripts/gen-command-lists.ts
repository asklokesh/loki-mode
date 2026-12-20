// Prints generated command lists from the registry for scripts/generate-stale-zero.sh.
// Usage: bun loki-ts/scripts/gen-command-lists.ts inline|table|settings|settings-count
//   settings        the text of docs/environment-variables.md, from SETTINGS
//   settings-count  how many distinct LOKI_ names the code reads, and how many of them are supported
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SETTINGS, renderSettingsPage, visibleCommands } from "../src/cli/registry.ts";

const ROOT = resolve(import.meta.dir, "../..");
/** Distinct LOKI_ names in the code the program ships (not tests, docs or built output). */
export function codeNames(): Set<string> {
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir)) {
      if (["node_modules", "dist", ".git", "__pycache__", "drizzle", "tests"].includes(e)) continue;
      const p = join(dir, e);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 3_000_000 && /\.(ts|tsx|sh|py|js|mjs|json|yml|yaml)$|^loki$/.test(e)) for (const m of readFileSync(p, "utf8").matchAll(/LOKI_[A-Z0-9_]+/g)) found.add(m[0]);
    }
  };
  for (const d of ["autonomy", "bin", "scripts", "loki-ts/src", "providers", "mcp", "dashboard", "packages/control-plane/src", "packages/control-plane/ui/src", "memory", "magic"]) {
    try { walk(join(ROOT, d)); } catch { /* a folder this install does not ship */ }
  }
  return found;
}

const mode = process.argv[2];
const cmds = visibleCommands();
if (mode === "inline") {
  console.log("Commands (generated from `loki-ts/src/cli/registry.ts`; full reference in `docs/CLI-REFERENCE.md`):");
  console.log("");
  console.log(cmds.map((c) => `\`${c.name}\``).join(", "));
} else if (mode === "table") {
  console.log("| Command | Description |");
  console.log("| --- | --- |");
  for (const c of cmds) {
    const aliases = (c.aliases ?? []).filter((a) => !a.startsWith("-"));
    const alias = aliases.length ? ` (alias: ${aliases.map((a) => `\`${a}\``).join(", ")})` : "";
    console.log(`| \`loki ${c.name}\`${alias} | ${c.desc.replace(/\|/g, "\\|")} |`);
    for (const s of c.subcommands ?? []) console.log(`| \`loki ${c.name} ${s.name}\` | ${s.desc.replace(/\|/g, "\\|")} |`);
  }
} else if (mode === "settings") {
  process.stdout.write(`${renderSettingsPage(codeNames().size)}\n`);
} else if (mode === "settings-count") {
  console.log(`LOKI_ names read by the code: ${codeNames().size}; supported: ${SETTINGS.length}`);
} else {
  console.error("usage: gen-command-lists.ts inline|table|settings|settings-count");
  process.exit(64);
}
