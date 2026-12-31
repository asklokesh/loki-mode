// Refuses a test driver started with the person's own home folder, before anything else loads. Every driver imports this first (tests/min/hygiene.sh).
// New file: lib.sh only covers what a suite starts, not a driver run by hand with bun.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";

const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };

// From the account database: Bun's homedir() and userInfo() both follow HOME, so neither can tell.
export function accountHome(): string | null {
  try {
    const name = execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) return null;
    const home = execFileSync("/bin/sh", ["-c", `printf %s ~${name}`], { encoding: "utf8" });
    return home.startsWith("/") ? home : null;
  } catch { return null; }
}

const home = process.env["HOME"], account = accountHome();
// LOKI_TEST_PERSON_HOME names a stand-in for the planted case; it can only add a refusal.
const theirs = [account, process.env["LOKI_TEST_PERSON_HOME"]].filter((p): p is string => !!p).map(real);
if (!home || !account || theirs.includes(real(home))) {
  console.error(`FAIL: test driver refused: ${!home ? "HOME is not set" : !account ? "the account's own home folder cannot be read" : `HOME is the person's own home folder (${home})`}. Run it through its tests/min suite, or with HOME=$(mktemp -d).`);
  process.exit(64);
}
