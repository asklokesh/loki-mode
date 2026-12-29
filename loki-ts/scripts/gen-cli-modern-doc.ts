// Regenerates docs/CLI-INVENTORY.md from the command registry.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderDoc } from "../src/cli/inventory_doc.ts";
import { REPO_ROOT } from "../src/util/paths.ts";

const target = join(REPO_ROOT, "docs", "CLI-INVENTORY.md");
const inventory = renderDoc(REPO_ROOT);
// Verification watches source metadata, including writes with identical bytes.
if (!existsSync(target) || readFileSync(target, "utf8") !== inventory) {
  writeFileSync(target, inventory);
}
