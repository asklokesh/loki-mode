// Every form of `loki verify` comes in here (cli.ts): a run's receipt or another signed document goes to engine10/verify_cmd.ts, --fast to fast.ts and the
// rest to change.ts. New file: it replaces cmd_verify of autonomy/loki.
import { readFileSync, statSync } from "node:fs";

/** Options only the receipt verifier has. */
const RECEIPT_OPTION = /^(--pubkey|--seal-composite|--max-age|--commit|--trusted-root|--label-version)(=|$)|^--(require-exogenous|sign-deploy|sign-provenance|url|receipt)$/;
/** Files that name themselves. */
const RECEIPT_FILE = /(^|\/)(composite\.json|attestation\.dsse\.json)$|\.sigstore\.json$|(^|\/)\.loki\/(groups\/[^/]+|runs\/e10-[^/]+)\/receipt\.json$/;
/** What a signed document of Loki says it is, whatever its file is called. */
const RECEIPT_TEXT = /loki\.deploy\/1|"schema" *: *"loki\.(v10\.receipt|transform\/1)|application\/vnd\.dev\.sigstore\.bundle|application\/vnd\.in-toto\+json/;

function holdsReceipt(path: string): boolean {
  try {
    return path.endsWith(".json") && statSync(path).isFile() && RECEIPT_TEXT.test(readFileSync(path, "utf8"));
  }
  catch {
    return false;
  }
}

/** True when the arguments are about a signed document, not about the change in this folder. */
export const isReceiptForm = (args: readonly string[]): boolean => args.some((a) => RECEIPT_OPTION.test(a) || RECEIPT_FILE.test(a) || holdsReceipt(a));

export async function runVerify(args: readonly string[]): Promise<number> {
  if (args.includes("--fast")) return (await import("./fast.ts")).runVerifyFast(args.filter((a) => a !== "--fast"));
  return (await import("./change.ts")).verifyChange(args);
}
