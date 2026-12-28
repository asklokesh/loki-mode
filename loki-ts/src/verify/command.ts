// Every form of `loki verify` comes in here (cli.ts): a run's receipt or another signed document goes to engine10/verify_cmd.ts, --fast to fast.ts and the
// rest to change.ts. New file: it replaces cmd_verify of autonomy/loki.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { listRunIds } from "../commands/run_status.ts";
import { lokiDir } from "../util/paths.ts";

/** Options only the receipt verifier has. */
const RECEIPT_OPTION = /^(--pubkey|--seal-composite|--max-age|--commit|--trusted-root|--label-version)(=|$)|^--(allow-unsigned|export-dsse|require-exogenous|sign-deploy|sign-provenance|url|receipt)$/;
/** Files that name themselves. */
const RECEIPT_FILE = /(^|[\\/])(receipt\.json|composite\.json|attestation\.dsse\.json)$|\.sigstore\.json$/;
export const isVerifyRunId = (s: string): boolean => /^e10-[A-Za-z0-9-]+$/.test(s);

/** What a signed document of Loki says it is, whatever its file is called. */
const RECEIPT_TEXT = /loki\.deploy\/1|"schema"\s*:\s*"loki\.(v10\.(?:receipt|group|(?:program-)?composite)|transform\/1)|application\/vnd\.dev\.sigstore\.bundle|application\/vnd\.in-toto\+json/;

function holdsReceipt(path: string): boolean {
  try {
    return (path.endsWith(".json") || path.startsWith("./") || isAbsolute(path)) &&
      statSync(path).isFile() && RECEIPT_TEXT.test(readFileSync(path, "utf8"));
  }
  catch {
    return false;
  }
}

/** Protect positional paths after the option terminator, even when their names are options. */
export function verifyArgs(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  if (end < 0) return args;
  return [...args.slice(0, end), ...args.slice(end + 1).map((a) => a.startsWith("-") ? `./${a}` : a)];
}

/** Called only after following the repository's run into its worktree. Bare verify
 *  falls back to the change only when there is no Loki 10 run. */
export function latestVerifyRun(root = join(lokiDir(), "runs")): string | undefined {
  return listRunIds(root).findLast(isVerifyRunId);
}

/** A named run stays a receipt request even if the run is missing. A value such
 *  as --base e10-feature or --out receipt.json never selects a different verifier. */
export function isReceiptForm(args: readonly string[]): boolean {
  if (args.includes("--require-prior-test")) return true;
  if (args.includes("--fast")) return false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--base" || a === "--out" || a === "--block-on") { i++; continue; }
    if (RECEIPT_OPTION.test(a) || isVerifyRunId(a) || RECEIPT_FILE.test(a) || holdsReceipt(a)) return true;
  }
  return false;
}

export async function runVerify(args: readonly string[]): Promise<number> {
  if (args.includes("--fast")) return (await import("./fast.ts")).runVerifyFast(args.filter((a) => a !== "--fast"));
  return (await import("./change.ts")).verifyChange(args);
}
