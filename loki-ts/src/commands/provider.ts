// Port of autonomy/loki cmd_provider() + cmd_provider_show()
// + cmd_provider_list(). Read-only operations only -- `set` stays in
// bash for Phase 2 (it mutates .loki/state/provider).
import { capabilitiesFor, matrixText } from "../providers/provider_guard.ts";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { commandExists, commandVersion } from "../util/shell.ts";
import { BOLD, CYAN, GREEN, YELLOW, RED, DIM, NC } from "../util/colors.ts";
import { lokiDir } from "../util/paths.ts";
import { suggestWord } from "../cli/registry.ts";
import { agentPins } from "../util/claude_model.ts";
import { IMAGE_PROVIDERS, LOOP_PROVIDER, PROVIDERS, REMOVED_PROVIDERS, VALID_PROVIDERS, isProtocolProvider, removedProviderMessage, removedSavedProviderHint, type ProviderName } from "../runner/types.ts";

type Provider = ProviderName;

// Must match auto_detect_provider() in providers/loader.sh, in ITS order --
// the order is the selection priority, not a display preference.
const ALL_PROVIDERS: readonly Provider[] = PROVIDERS;

// Per-provider install hint, byte-matching autonomy/loki doctor_provider_install_cmd.
// Shared by `loki doctor` and `loki provider list`.
export const PROVIDER_INSTALL: Readonly<Record<string, string>> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  opencode: "npm install -g opencode-ai",
};

function readSavedProvider(): string {
  const path = resolve(lokiDir(), "state", "provider");
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf-8").trim();
  } catch {
    return "";
  }
}

function defaultProvider(positional: string | undefined, saved: string): string {
  return positional || process.env["LOKI_PROVIDER"] || saved || "claude";
}

export function runProviderShow(positional?: string): number {
  if (positional && !VALID_PROVIDERS.has(positional)) {
    process.stderr.write(
      `${RED}Error: unknown provider '${positional}'. Valid providers: ${[...VALID_PROVIDERS].join(", ")}${NC}\n`,
    );
    return 2;
  }
  const saved = readSavedProvider();
  const current = defaultProvider(positional, saved);
  // A removed provider saved in .loki/state/provider: the migration line and how to clear it, as `loki start` says.
  if (!positional && !process.env["LOKI_PROVIDER"] && current === saved && REMOVED_PROVIDERS.has(saved)) {
    process.stderr.write(removedProviderMessage(saved) + removedSavedProviderHint(saved));
    return 2;
  }

  process.stdout.write(`${BOLD}Current Provider${NC}\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`${CYAN}Provider:${NC} ${current}\n`);

  switch (current) {
    case "claude":
      process.stdout.write(`${GREEN}Status:${NC}   Full features (subagents, parallel, MCP)\n`);
      break;
    case "opencode":
      process.stdout.write(`${GREEN}Status:${NC}   Model-agnostic mode (75+ providers, MCP)\n`);
      break;
    default:
      // Match bash: no status line for unknown providers.
      if (isProtocolProvider(current)) process.stdout.write(`${GREEN}Status:${NC}   In a container, through the Agent Client Protocol (limited; docs/coding-agents.md)\n`);
      if (current === LOOP_PROVIDER) process.stdout.write(`${GREEN}Status:${NC}   Loki's own loop, any model, in a container (docs/coding-agents.md)\n`);
      break;
  }

  if (!positional && process.env["LOKI_PROVIDER"]) {
    process.stdout.write(`${DIM}(from LOKI_PROVIDER, which beats the saved choice)${NC}\n`);
  } else if (saved) {
    process.stdout.write(`${DIM}(saved in .loki/state/provider)${NC}\n`);
  } else {
    process.stdout.write(`${DIM}(default - not explicitly set)${NC}\n`);
  }

  process.stdout.write(`\n`);
  process.stdout.write(`Switch provider: ${CYAN}loki provider set <name>${NC}\n`);
  process.stdout.write(`Available:       ${CYAN}loki provider list${NC}\n`);
  return 0;
}

// Tiers per CLAUDE.md: claude full (1), opencode model-agnostic.
const PROVIDER_TIER: Readonly<Partial<Record<Provider, string>>> = {
  claude: "1",
  opencode: "model-agnostic",
};
/** The agents of the sandbox image, each with the version it holds. */
const imageAgents = (): { name: Provider; version: string | null }[] => { const pins = agentPins(); return IMAGE_PROVIDERS.map((name) => ({ name, version: pins[name] ?? null })); };

/** Machine-readable provider list for CI and editor integrations. */
export async function runProviderListJson(): Promise<number> {
  const providers = await Promise.all(
    ALL_PROVIDERS.map(async (name) => {
      const installed = (await commandExists(name)) !== null;
      const version = installed ? await commandVersion(name) : null;
      return { name, tier: PROVIDER_TIER[name], installed, version };
    }),
  );
  const inImage = imageAgents().map(({ name, version }) => ({ name, tier: name === LOOP_PROVIDER ? "loop" : "protocol", installed: false, version, in_image: true }));
  process.stdout.write(`${JSON.stringify({ providers: [...providers, ...inImage] }, null, 2)}\n`);
  return 0;
}

export async function runProviderList(): Promise<number> {
  const saved = readSavedProvider();
  const current = process.env["LOKI_PROVIDER"] || saved || "claude";

  process.stdout.write(`${BOLD}Available Providers${NC}\n`);
  process.stdout.write(`\n`);

  const installed = await Promise.all(
    ALL_PROVIDERS.map(async (p) => [p, (await commandExists(p)) !== null] as const),
  );
  const statusOf = new Map<Provider, string>();
  for (const [p, isInstalled] of installed) {
    statusOf.set(p, isInstalled ? `${GREEN}installed${NC}` : `${RED}not installed${NC}`);
  }

  // Bash output preserves exact column alignment via padded labels.
  const rows: ReadonlyArray<readonly [Provider, string]> = [
    ["claude", "claude  - Claude Code (Anthropic)    "],
    ["opencode", "opencode - opencode (multi-provider) "],
  ];

  for (const [p, label] of rows) {
    const marker = current === p ? ` ${CYAN}(current)${NC}` : "";
    process.stdout.write(`  ${label} ${statusOf.get(p)}${marker}\n`);
  }

  for (const { name, version } of imageAgents()) {
    const marker = current === name ? ` ${CYAN}(current)${NC}` : "";
    const what = name === LOOP_PROVIDER ? "Loki's own loop, any model behind an API" : "in a container, Agent Client Protocol";
    process.stdout.write(`  ${name.padEnd(8)} - ${what}  ${DIM}in the sandbox image${version ? ` (${version})` : ""}${NC}${marker}\n`);
  }

  // Hints go to STDERR so stdout carries only the status lines (a choice
  // kept from the former bun-parity gate, which captured stdout only).
  for (const [p, isInstalled] of installed) {
    if (!isInstalled && PROVIDER_INSTALL[p]) {
      process.stderr.write(`  ${YELLOW}Install ${p}: ${PROVIDER_INSTALL[p]}${NC}\n`);
    }
  }

  process.stdout.write(`\n`);
  process.stdout.write(`Set provider: ${CYAN}loki provider set <name>${NC}\n`);
  return 0;
}

/** LM-004: the capability rows for one provider (all engines), straight from the table. Unknown name exits 1. */
export function runProviderInfoJson(name?: string): number {
  const provider = name ?? defaultProvider(undefined, readSavedProvider());
  const rows = capabilitiesFor(provider);
  if (rows.length === 0) {
    process.stderr.write(`Unknown provider: ${provider}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify({ provider, capabilities: rows }, null, 2)}\n`);
  return 0;
}

export function printProviderHelp(): number {
  process.stdout.write(`${BOLD}Loki Mode Provider Management${NC}\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`Usage: loki provider <command>\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`Commands:\n`);
  process.stdout.write(`  show     Show current provider (default)\n`);
  process.stdout.write(`  set      Set provider for this project\n`);
  process.stdout.write(`  list     List available providers (--json: name, tier, installed, version)\n`);
  process.stdout.write(`  info     Show provider details (--json: capability contract)\n`);
  process.stdout.write(`  matrix   Show the capability matrix per provider and engine\n`);
  process.stdout.write(`  models   Show resolved model configuration for all providers\n`);
  process.stdout.write(`\n`);
  process.stdout.write(`Examples:\n`);
  process.stdout.write(`  loki provider show\n`);
  process.stdout.write(`  loki provider set claude\n`);
  process.stdout.write(`  loki provider set opencode\n`);
  process.stdout.write(`  loki provider list\n`);
  process.stdout.write(`  loki provider list --json\n`);
  process.stdout.write(`  loki provider info opencode\n`);
  process.stdout.write(`  loki provider models\n`);
  return 0;
}

export async function runProvider(argv: readonly string[]): Promise<number> {
  const sub = argv[0] ?? "show";
  const rest = argv.slice(1);
  // A removed provider named to any subcommand (show, info, set, models) gets the one migration line, exit 2.
  const removed = rest.find((a) => REMOVED_PROVIDERS.has(a));
  if (removed) { process.stderr.write(removedProviderMessage(removed)); return 2; }
  switch (sub) {
    case "show":
    case "current":
      return runProviderShow(rest[0]);
    case "list":
      if (rest.includes("--json")) return runProviderListJson();
      return runProviderList();
    case "matrix":
      process.stdout.write(matrixText());
      return 0;
    case "info":
      if (rest.includes("--json")) return runProviderInfoJson(rest.find((a) => !a.startsWith("--")));
      return execLegacyBash(["provider", sub, ...rest]);
    case "set":
    case "models":
      // Defer to bash for write/lookup commands not in Phase 2 scope.
      return execLegacyBash(["provider", sub, ...rest]);
    case "help":
    case "-h":
    case "--help":
      return printProviderHelp();
    default:
      process.stderr.write(`loki provider: unknown subcommand '${sub}' (see 'loki provider help')\n`);
      {
        const hint = suggestWord(sub, PROVIDER_SUBCOMMANDS);
        if (hint) process.stderr.write(`Did you mean '${hint}'?\n`);
      }
      printProviderHelp();
      return 2;
  }
}

const PROVIDER_SUBCOMMANDS = ["show", "current", "list", "matrix", "info", "set", "models", "help"] as const;

// Hand off to autonomy/loki for commands that aren't in this phase yet.
// Defined here to avoid a circular import; cli.ts also exports a copy.
async function execLegacyBash(args: readonly string[]): Promise<number> {
  const { run } = await import("../util/shell.ts");
  const { resolve: resolvePath } = await import("node:path");
  const { REPO_ROOT } = await import("../util/paths.ts");
  const bashCmd = resolvePath(REPO_ROOT, "autonomy", "loki");
  // v7.4.2 fix (BUG-9): 1h cap on legacy bash fall-through; without it a
  // hung legacy bash command would hang the Bun CLI indefinitely.
  const r = await run([bashCmd, ...args], {
    env: { LOKI_LEGACY_BASH: "1" },
    timeoutMs: 3600000,
  });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  return r.exitCode;
}
