// `loki outcomes` with LOKI_OUTCOMES_SOURCE=control: the Control Plane accuracy ledger in the CLI and an owner's corrections of it. New file name: it is
// what was left of commands/trust.ts once `loki trust` was removed, and no other command file reads this ledger.
import { hubHeaders, hubUrl } from "../util/credential_env.ts";

// The ledger is the accuracy block of the Control Plane's GET /v1/stats/outcomes (with the owner token, util/credential_env.ts hubHeaders).
// The Control Plane is LOKI_CONTROL_URL, else the running instance this install recorded (discoverControlUrl, as `loki queue` finds it); it is never
// started or restarted from here.

type Rate = { value: number | null; label: string; text: string };
type Bucket = { changes: number; no_pr: number; open: number; closed_unmerged: number; merged: number; reverted: number; kept: number; revert_unknown: number; pr_unknown: number; merge_rate: Rate; revert_rate: Rate; merged_of_all?: Rate };
export interface Ledger { url: string; accuracy: { min_sample: number; changes: number; by_label: Record<string, Bucket>; by_repo: Record<string, Record<string, Bucket>>; refresh?: { pr_outcomes_rows?: number; last_checked_at?: string | null } } }

/** The Control Plane URL (LOKI_CONTROL_URL, else the recorded running instance), or the one-line reason there is none. */
async function controlUrlOf(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<{ url: string } | string> {
  let url: string | null = env.LOKI_CONTROL_URL ? hubUrl(env, env.LOKI_CONTROL_URL) : null;
  if (!url && env.LOKI_CONTROL !== "0") {
    try {
      const { discoverControlUrl } = await import("../../../packages/control-plane/src/shipper/discover.ts");
      url = (await discoverControlUrl(env, { fetchImpl }))?.replace(/\/+$/, "") ?? null;
    } catch { url = null; }
  }
  if (!url) return env.LOKI_CONTROL === "0" ? "LOKI_CONTROL=0 and no LOKI_CONTROL_URL is set" : "no Control Plane is running (set LOKI_CONTROL_URL or run `loki control serve`)";
  return { url };
}

/** The ledger, or the one-line reason there is none. Never throws; 3 s timeout. */
export async function fetchLedger(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<Ledger | string> {
  const cu = await controlUrlOf(env, fetchImpl);
  if (typeof cu === "string") return cu;
  const url = cu.url;
  try {
    const r = await fetchImpl(`${url}/v1/stats/outcomes`, { headers: hubHeaders(env, url), signal: AbortSignal.timeout(3000) });
    if (r.status === 401 || r.status === 403) return `the Control Plane at ${url} refused the request (HTTP ${r.status}; the ledger needs that Hub's owner token in LOKI_CONTROL_TOKEN)`;
    if (r.status !== 200) return `the Control Plane at ${url} answered HTTP ${r.status}`;
    const acc = ((await r.json()) as { accuracy?: unknown }).accuracy as Ledger["accuracy"] | { error?: unknown } | undefined;
    if (!acc || typeof acc !== "object") return `the Control Plane at ${url} has no accuracy ledger (an older version)`;
    if ("error" in acc && typeof acc.error === "string") return `the Control Plane at ${url}: ${acc.error}`;
    return { url, accuracy: acc as Ledger["accuracy"] };
  } catch (e) {
    return `nothing answered at ${url} (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** A repository name or label from the Control Plane (origin_repo is whatever a run recorded) as printable text: control characters become "?" and
 *  the result is cut to 100 characters, so a hostile name cannot move the cursor, clear the screen or forge a line. */
export const printable = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?").slice(0, 100);
const rateText = (r: Rate): string => (r.value === null ? `${r.label} (${r.text})` : `${(r.value * 100).toFixed(1)}% (${r.text})`);
const bucketLine = (label: string, b: Bucket): string =>
  `  ${label}: ${b.changes} Change${b.changes === 1 ? "" : "s"}, ${b.no_pr} with no pull request; merged ${rateText(b.merge_rate)}; reverted ${rateText(b.revert_rate)}${b.merged_of_all ? `; merged of all ${rateText(b.merged_of_all)}` : ""}`;
/** The ledger as text: one line per label, overall, then per repository. */
export function formatLedger(l: Ledger): string {
  const a = l.accuracy, out = [`Accuracy ledger (Control Plane ${l.url}): what happened to each Change's pull request after Loki labelled it`];
  out.push(`  A rate is shown only when at least ${a.min_sample} Changes are known; "unknown" is never counted as merged or kept. ${a.changes} Change${a.changes === 1 ? "" : "s"} in all; pull requests last checked ${a.refresh?.last_checked_at ?? "never (the refresh pass is off or has not run; LOKI_CP_ACCURACY=1 on the server turns it on)"}.`);
  out.push(`  Kept means no revert was found by two text rules (a "This reverts commit <sha>." line, a "Reverts owner/name#N" pull request); an undo by a later fix, an edited revert message or a force-push is not detected.`);
  for (const [k, b] of Object.entries(a.by_label)) out.push(bucketLine(printable(k), b));
  for (const [repo, labels] of Object.entries(a.by_repo)) {
    out.push(`  ${printable(repo)}:`);
    for (const [k, b] of Object.entries(labels)) out.push(`  ${bucketLine(printable(k), b)}`);
  }
  return out.join("\n") + "\n";
}

/** `loki outcomes [--json]` with LOKI_OUTCOMES_SOURCE=control (autonomy/loki cmd_outcomes hands it here). Prints the Control Plane ledger and exits 0,
 *  or 3 when it holds no Change. No ledger: one stderr line and exit 69, and cmd_outcomes then says what replaced the local ledger. */
export async function runOutcomesControl(args: readonly string[], fetchImpl: typeof fetch = fetch): Promise<number> {
  if (args[0] === "override") return runOutcomesOverride(args.slice(1), fetchImpl);
  if (args.some((a) => a !== "--json")) { process.stderr.write("loki outcomes: with LOKI_OUTCOMES_SOURCE=control only --json is read from the Control Plane\n"); return 69; }
  const l = await fetchLedger(process.env, fetchImpl);
  if (typeof l === "string") { process.stderr.write(`loki outcomes: LOKI_OUTCOMES_SOURCE=control, but ${l}; nothing was read\n`); return 69; }
  process.stdout.write(args.includes("--json") ? JSON.stringify({ source: "control", control_url: l.url, ...l.accuracy }, null, 2) + "\n" : formatLedger(l));
  return l.accuracy.changes > 0 ? 0 : 3;
}

const OVERRIDE_USAGE = "Usage: loki outcomes override <pull request URL> --reverted|--not-reverted|--clear --reason TEXT   (needs LOKI_OUTCOMES_SOURCE=control)\n";
/** `loki outcomes override`: an owner correction of one pull request's revert outcome in the Control Plane ledger (POST
 *  /v1/stats/accuracy/override, owner token). Recorded with who ($USER when it is a plain name), when and why; shown as an override; audited.
 *  Exit 0 recorded, 1 refused or unreachable, 2 usage. */
export async function runOutcomesOverride(args: readonly string[], fetchImpl: typeof fetch = fetch): Promise<number> {
  const url = args[0];
  const kinds = args.filter((a) => a === "--reverted" || a === "--not-reverted" || a === "--clear");
  const ri = args.indexOf("--reason"), reason = ri >= 0 ? args[ri + 1] : undefined;
  const known = new Set(["--reverted", "--not-reverted", "--clear", "--reason"]);
  const extra = args.slice(1).filter((a, i, all) => !known.has(a) && all[i - 1] !== "--reason");
  if (!url || url.startsWith("-") || kinds.length !== 1 || !reason || extra.length > 0) { process.stderr.write(OVERRIDE_USAGE); return 2; }
  const cu = await controlUrlOf(process.env, fetchImpl);
  if (typeof cu === "string") { process.stderr.write(`loki outcomes override: ${cu}; nothing recorded\n`); return 1; }
  const by = /^[A-Za-z0-9._@-]{1,64}$/.test(process.env.USER ?? "") ? process.env.USER : undefined;
  const outcome = kinds[0] === "--reverted" ? "reverted" : kinds[0] === "--not-reverted" ? "not_reverted" : "clear";
  try {
    const r = await fetchImpl(`${cu.url}/v1/stats/accuracy/override`, { method: "POST", headers: { "content-type": "application/json", ...hubHeaders(process.env, cu.url) }, body: JSON.stringify({ pr_url: url, outcome, reason, ...(by ? { by } : {}) }), signal: AbortSignal.timeout(5000) });
    const b = (await r.json().catch(() => ({}))) as { error?: unknown; pr_key?: unknown; by?: unknown; at?: unknown };
    if (r.status !== 200) { process.stderr.write(`loki outcomes override: the Control Plane at ${cu.url} refused it (HTTP ${r.status}${typeof b.error === "string" ? `: ${b.error}` : ""}); nothing recorded\n`); return 1; }
    process.stdout.write(`override recorded: ${String(b.pr_key)} ${outcome === "clear" ? "override cleared" : `-> ${outcome}`} by ${String(b.by)} at ${String(b.at)}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`loki outcomes override: nothing answered at ${cu.url} (${e instanceof Error ? e.message : String(e)}); nothing recorded\n`);
    return 1;
  }
}
