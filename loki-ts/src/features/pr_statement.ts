// The attested statement of a pull request check (#993): an in-toto Statement v1 signed with Sigstore by the `sign` job of the
// workflow on the repository's default branch, and its verifier. New file: receipt_dsse.ts signs with a key this machine holds, and this one has
// no key at all, its identity is the workflow. docs/STATEMENT-SPEC.md defines every field and the verification steps; change both together.
//
// What makes it hold: a pull request can change any workflow file on its own branch, and GitHub gives such a run an identity too. That identity names
// the pull request's ref and event, so the verifier pins the file, the default branch and the event, and takes all three from the person who
// verifies, never from the statement.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getVersion } from "../version.ts";
import { DSSE_PAYLOAD_TYPE, STATEMENT_TYPE } from "./receipt_dsse.ts";
import { jsonTooDeep } from "../util/receipt_signer.ts";
import { LABEL_DEFINITION_VERSION } from "../engine10/types.ts";
import type { VerifyPrResult } from "../commands/verify_pr.ts";
import type { ExplainRec } from "../util/check_result.ts";

export const PR_PREDICATE_TYPE = "https://autonomi.dev/loki/pr-check/v1";
export const PR_STATEMENT_FILE = "loki-statement.sigstore.json";
/** The workflow the certificate is pinned to, the event it may run on, and who runs it. */
export const ATTEST_WORKFLOW = ".github/workflows/loki-verify.yml";
export const ATTEST_EVENT = "pull_request_target";
const ATTEST_RUNNER = "github-hosted";
const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_URL = "https://github.com";
const SLSA_BUILD_TYPE = "https://autonomi.dev/loki/pr-check/github-actions/v1";
const PUBLIC_SIGSTORE = /(?:^|\.)(?:sigstore|sigstage)\.dev\.?$/i; // the service and its public staging twin; a name may end in a dot
const SHA = /^[0-9a-f]{40,64}$/;
const REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
const MAX_FILE = 4 << 20;

type Rec = Record<string, unknown>;
const isRec = (x: unknown): x is Rec => !!x && typeof x === "object" && !Array.isArray(x);
const strOf = (x: unknown): string | null => (typeof x === "string" && x !== "" ? x : null);
const at = (x: unknown, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (isRec(v) ? v[k] : undefined), x);

/** Where the signature is recorded: Sigstore's public log, a log of the repository's own Sigstore, or no log at all (a time stamp only). */
export type LogMode = "public" | "private" | "none";

/** What GitHub says about the run that signs. Every value comes from the runner's own variables and event file, none from the check's result. */
export interface RunContext {
  repo: string;
  repoId: string;
  visibility: string;
  defaultBranch: string;
  workflowRef: string;
  workflowSha: string;
  event: string;
  runId: string;
  runAttempt: string;
  prNumber: number;
  headSha: string;
}

/** The run's context, or why it is not one that may sign. */
export function runContext(env: NodeJS.ProcessEnv): RunContext | { error: string } {
  const file = env["GITHUB_EVENT_PATH"] ?? "";
  let event: unknown;
  try {
    event = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { error: "this command runs in the sign job of the workflow that `loki verify-pr init --attest` writes, and there is no GitHub event here" };
  }
  const repo = env["GITHUB_REPOSITORY"] ?? "";
  const defaultBranch = strOf(at(event, "repository", "default_branch"));
  const headSha = strOf(at(event, "pull_request", "head", "sha"));
  const prNumber = at(event, "pull_request", "number");
  if ((env["GITHUB_SERVER_URL"] ?? GITHUB_URL) !== GITHUB_URL) return { error: "statements are signed on github.com only" };
  if (env["GITHUB_EVENT_NAME"] !== ATTEST_EVENT) return { error: `the event is ${env["GITHUB_EVENT_NAME"] ?? "unknown"}, and only ${ATTEST_EVENT} runs the workflow of the default branch` };
  if (!REPO.test(repo) || defaultBranch === null || headSha === null || !SHA.test(headSha) || !Number.isInteger(prNumber)) return { error: "the GitHub event names no repository, default branch or pull request head" };
  const want = `${repo}/${ATTEST_WORKFLOW}@refs/heads/${defaultBranch}`;
  const workflowRef = env["GITHUB_WORKFLOW_REF"] ?? "";
  if (workflowRef !== want) return { error: `the workflow is ${workflowRef || "unknown"}, and a statement is accepted only from ${want}` };
  const workflowSha = env["GITHUB_WORKFLOW_SHA"] ?? "";
  const runId = env["GITHUB_RUN_ID"] ?? "";
  const runAttempt = env["GITHUB_RUN_ATTEMPT"] ?? "";
  if (!SHA.test(workflowSha) || !/^\d+$/.test(runId) || !/^\d+$/.test(runAttempt)) return { error: "the GitHub run names no workflow commit, run id or attempt" };
  const visibility = strOf(at(event, "repository", "visibility")) ?? (at(event, "repository", "private") === false ? "public" : "private");
  return { repo, repoId: env["GITHUB_REPOSITORY_ID"] ?? "", visibility, defaultBranch, workflowRef, workflowSha, event: ATTEST_EVENT, runId, runAttempt, prNumber: prNumber as number, headSha };
}

/** Why this result is not the check of this run's pull request at this run's commit, or null. */
export function resultProblem(res: VerifyPrResult, ctx: RunContext): string | null {
  if (res.pr.host !== undefined || res.pr.repo.toLowerCase() !== ctx.repo.toLowerCase() || res.pr.number !== ctx.prNumber) return `the result is for ${res.pr.repo}#${res.pr.number}, and this run is for ${ctx.repo}#${ctx.prNumber}`;
  if (res.head !== ctx.headSha) return `the result is for commit ${res.head ?? "unknown"}, and this run is for ${ctx.headSha}: push again or re-run the check`;
  if (res.base === null) return "the result names no base commit";
  return null;
}

/** The in-toto Statement v1. Ids, digests, commands and words Loki chose only: no test output and no reason text, because the statement is made to be passed on. */
export function buildPrStatement(res: VerifyPrResult, resultBytes: string, ctx: RunContext, log: LogMode): Rec {
  const repoUri = `git+${GITHUB_URL}/${ctx.repo}`;
  const invocation = `${GITHUB_URL}/${ctx.repo}/actions/runs/${ctx.runId}/attempts/${ctx.runAttempt}`;
  const provenance = {
    buildDefinition: {
      buildType: SLSA_BUILD_TYPE,
      externalParameters: { workflow: { ref: `refs/heads/${ctx.defaultBranch}`, repository: `${GITHUB_URL}/${ctx.repo}`, path: ATTEST_WORKFLOW }, pull_request: ctx.prNumber },
      internalParameters: { github: { event_name: ctx.event, repository_id: ctx.repoId, runner_environment: ATTEST_RUNNER } },
      resolvedDependencies: [
        { uri: `${repoUri}@refs/heads/${ctx.defaultBranch}`, name: "workflow", digest: { gitCommit: ctx.workflowSha } },
        { uri: repoUri, name: "base", digest: { gitCommit: res.base } },
        { uri: `${repoUri}@refs/pull/${ctx.prNumber}/head`, name: "head", digest: { gitCommit: res.head } },
      ],
    },
    runDetails: { builder: { id: `${GITHUB_URL}/${ctx.workflowRef}`, version: { "loki-mode": getVersion() } }, metadata: { invocationId: invocation } },
  };
  return {
    _type: STATEMENT_TYPE,
    subject: [{ name: `git+commit:${res.head}`, digest: { gitCommit: res.head } }],
    predicateType: PR_PREDICATE_TYPE,
    predicate: {
      schema: "loki.pr-check/1",
      label: res.verdict,
      label_definition_version: LABEL_DEFINITION_VERSION,
      limit: res.limit ?? null,
      pull_request: { repository: ctx.repo, number: ctx.prNumber },
      base: res.base,
      head: res.head,
      source: res.source ?? null,
      checks: res.checks,
      issues: res.issues.map((i) => ({ ref: i.ref, trusted: i.trusted })),
      isolation: { tier: "container", network: "none", credentials: "none", image: res.image ?? null },
      log,
      result_sha256: createHash("sha256").update(resultBytes).digest("hex"),
      loki_version: getVersion(),
      provenance,
    },
  };
}

const urlsOf = (config: unknown, key: string): string[] => {
  const list = isRec(config) ? config[key] : undefined;
  return Array.isArray(list) ? list.flatMap((s) => (isRec(s) && typeof s["url"] === "string" ? [s["url"]] : [])) : [];
};
/** https, or a loopback address (a Sigstore on this machine). */
function plainUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.username === "" && (p.protocol === "https:" || (p.protocol === "http:" && /^(?:127\.0\.0\.1|localhost|\[::1\])$/.test(p.hostname)));
  } catch {
    return false;
  }
}
const publicHost = (u: string): boolean => PUBLIC_SIGSTORE.test(new URL(u).hostname);

export type SigningChoice = { log: LogMode; config: Rec | null } | { refused: string };
/** Which Sigstore signs. No config: the public one, for a public repository only, because its log and its certificate log publish the repository's name and commit
 *  for good. LOKI_SIGSTORE_CONFIG holds a Sigstore signing config (the standard JSON): then that one signs, and its log, or no log, is stated. */
export function chooseSigstore(visibility: string, configText: string): SigningChoice {
  if (configText.trim() === "") {
    if (visibility === "public") return { log: "public", config: null };
    return { refused: `the repository is ${visibility}, and Sigstore's public log would publish its name and commits for good. Set the repository variable LOKI_SIGSTORE_CONFIG to the signing config of your own Sigstore` };
  }
  let config: unknown;
  try {
    config = JSON.parse(configText);
  } catch {
    return { refused: "LOKI_SIGSTORE_CONFIG is not JSON" };
  }
  if (!isRec(config)) return { refused: "LOKI_SIGSTORE_CONFIG is not a Sigstore signing config" };
  const ca = urlsOf(config, "caUrls");
  const logs = isRec(config["rekorTlogConfig"]) ? urlsOf(config, "rekorTlogUrls") : [];
  const stamps = isRec(config["tsaConfig"]) ? urlsOf(config, "tsaUrls") : [];
  if (ca.length === 0) return { refused: "LOKI_SIGSTORE_CONFIG names no certificate authority (caUrls)" };
  if (logs.length === 0 && stamps.length === 0) return { refused: "LOKI_SIGSTORE_CONFIG names neither a log nor a time stamp authority, so nothing would show when the statement was signed" };
  if (![...ca, ...logs, ...stamps].every(plainUrl)) return { refused: "every address in LOKI_SIGSTORE_CONFIG must be https" };
  const shared = [...ca, ...logs].some(publicHost);
  if (shared && visibility !== "public") return { refused: `the repository is ${visibility}, and LOKI_SIGSTORE_CONFIG names the public Sigstore, which would publish its name and commits for good` };
  return { log: logs.length === 0 ? "none" : shared ? "public" : "private", config };
}

/** Signs a statement as this job. The identity comes from the job's own token; nothing is stored. */
export async function signPrStatement(statement: Rec, config: Rec | null): Promise<string> {
  const { SigningConfig } = await import("@sigstore/protobuf-specs");
  const { bundleBuilderFromSigningConfig, CIContextProvider } = await import("@sigstore/sign");
  const { bundleToJSON } = await import("@sigstore/bundle");
  const signingConfig = SigningConfig.fromJSON(config ?? (await publicTarget("signing_config.v0.2.json")));
  const builder = bundleBuilderFromSigningConfig({ signingConfig, identityProvider: new CIContextProvider("sigstore"), bundleType: "dsseEnvelope", fetchOptions: { timeout: 20_000, retry: { retries: 3 } } });
  const bundle = await builder.create({ type: DSSE_PAYLOAD_TYPE, data: Buffer.from(JSON.stringify(statement), "utf8") });
  return `${JSON.stringify(bundleToJSON(bundle))}\n`;
}

/** One file of the public Sigstore's signed repository (its keys and addresses). Read over the network, checked against the root this Loki ships, and cached. */
async function publicTarget(name: string): Promise<Rec> {
  if (process.env["LOKI_AIRGAP"] === "true") throw new Error("LOKI_AIRGAP is set, so nothing was fetched");
  const { initTUF } = await import("@sigstore/tuf");
  const tuf = await initTUF({ retry: 2, timeout: 10_000 });
  return JSON.parse(await tuf.getTarget(name)) as Rec;
}

/** An error of the signing or trust library in one line. A library message can quote the identity token, so anything shaped like one is cut. */
function plainError(e: unknown): string {
  const all: string[] = [];
  for (let x: unknown = e, n = 0; x instanceof Error && n < 4; x = x.cause, n++) all.push(x.message);
  const text = all.length > 0 ? all.join(": ") : String(e);
  return text.replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "(token)").replace(/\s+/g, " ").slice(0, 300);
}

/** What the person who verifies knows: the repository, its default branch and the commit they are about to trust. */
export interface StatementPins { repo: string; branch: string; commit: string }
export interface StatementResult { verdict: "VERIFIED" | "NOT ATTESTED"; reasons: string[]; label?: string; limit?: string | null; lines: string[] }

const OID = { runner: 11, sourceRepo: 12, sourceRef: 14, configUri: 18, configDigest: 19, trigger: 20, invocation: 21 } as const;
/** A Fulcio certificate extension (1.3.6.1.4.1.57264.1.N, a DER UTF8String), or null. */
function claimOf(oids: { oid?: { id: number[] }; value: Buffer }[], n: number): string | null {
  const id = `1.3.6.1.4.1.57264.1.${n}`;
  const found = oids.filter((o) => o.oid?.id.join(".") === id);
  if (found.length !== 1) return null;
  const der = Buffer.from(found[0]!.value);
  if (der.length < 2 || der[0] !== 0x0c) return null;
  const long = (der[1]! & 0x80) !== 0;
  const skip = long ? 2 + (der[1]! & 0x7f) : 2;
  const length = long ? der.subarray(2, skip).reduce((v, b) => v * 256 + b, 0) : der[1]!;
  return der.length === skip + length ? der.subarray(skip).toString("utf8") : null;
}

/** The verification steps of docs/STATEMENT-SPEC.md, in its order. `root` is a Sigstore trusted root (the standard JSON). Throws only when `root` is not one. */
export async function verifyPrStatement(text: string, pins: StatementPins, root: Rec): Promise<StatementResult> {
  const { bundleFromJSON, isBundleWithDsseEnvelope, isBundleWithPublicKey } = await import("@sigstore/bundle");
  const { TrustedRoot } = await import("@sigstore/protobuf-specs");
  const { Verifier, toSignedEntity, toTrustMaterial } = await import("@sigstore/verify");
  const no = (...reasons: string[]): StatementResult => ({ verdict: "NOT ATTESTED", reasons, lines: [] });
  const trusted = TrustedRoot.fromJSON(root);
  // 1. The file is a Sigstore bundle around one signed in-toto statement, with a certificate.
  let bundle: ReturnType<typeof bundleFromJSON>;
  try {
    bundle = bundleFromJSON(JSON.parse(text));
  } catch {
    return no("the file is not a Sigstore bundle");
  }
  if (!isBundleWithDsseEnvelope(bundle) || isBundleWithPublicKey(bundle)) return no("the bundle does not hold a signed statement with a certificate");
  const envelope = bundle.content.dsseEnvelope;
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE || envelope.signatures.length !== 1) return no("the bundle does not hold one in-toto statement with one signature");
  // 2. The signature, the certificate's chain and the log or time stamp hold.
  const logged = bundle.verificationMaterial.tlogEntries.length;
  let signer: ReturnType<InstanceType<typeof Verifier>["verify"]>;
  try {
    const verifier = new Verifier(toTrustMaterial(trusted), { tlogThreshold: logged > 0 ? 1 : 0, ctlogThreshold: trusted.ctlogs.length > 0 ? 1 : 0, timestampThreshold: 1 });
    signer = verifier.verify(toSignedEntity(bundle));
  } catch (e) {
    return no(`the signature does not hold: ${plainError(e)}`);
  }
  // 3. The signer is the workflow on the default branch of the repository the verifier named.
  const oids = signer.identity?.oids ?? [];
  const workflow = `${GITHUB_URL}/${pins.repo}/${ATTEST_WORKFLOW}@refs/heads/${pins.branch}`;
  const identity: [string, string, string | null | undefined][] = [
    ["workflow", workflow, signer.identity?.subjectAlternativeName],
    ["workflow that started the run", workflow, claimOf(oids, OID.configUri)],
    ["token issuer", OIDC_ISSUER, signer.identity?.extensions?.issuer],
    ["repository", `${GITHUB_URL}/${pins.repo}`, claimOf(oids, OID.sourceRepo)],
    ["branch", `refs/heads/${pins.branch}`, claimOf(oids, OID.sourceRef)],
    ["event", ATTEST_EVENT, claimOf(oids, OID.trigger)],
    ["runner", ATTEST_RUNNER, claimOf(oids, OID.runner)],
  ];
  const wrong = identity.filter(([, want, got]) => got !== want).map(([name, want, got]) => `signed by another ${name}: ${JSON.stringify(got ?? "none")}, expected ${JSON.stringify(want)}`);
  if (wrong.length > 0) return no(...wrong);
  // 4. The payload is Loki's statement about the commit the verifier named.
  let statement: unknown;
  try {
    statement = JSON.parse(envelope.payload.toString("utf8"));
  } catch {
    return no("the signed payload is not JSON");
  }
  if (!isRec(statement) || jsonTooDeep(statement) || statement["_type"] !== STATEMENT_TYPE) return no("the signed payload is not an in-toto Statement v1");
  if (statement["predicateType"] !== PR_PREDICATE_TYPE) return no(`the statement is of another kind: ${JSON.stringify(statement["predicateType"])}`);
  const p = statement["predicate"];
  const subject = statement["subject"];
  if (!isRec(p) || p["schema"] !== "loki.pr-check/1") return no("the statement's schema is not loki.pr-check/1");
  const covered = Array.isArray(subject) && subject.length === 1 ? strOf(at(subject[0], "digest", "gitCommit")) : null;
  if (covered === null || covered !== p["head"]) return no("the statement does not name one commit");
  if (covered !== pins.commit) return no(`the statement is for commit ${covered}, not ${pins.commit}`);
  const about = strOf(at(p, "pull_request", "repository"));
  if (about !== pins.repo) return no(`the statement is for a pull request of ${JSON.stringify(about)}, not ${pins.repo}`);
  // 5. The provenance inside is the certificate's own run.
  const provenance: [string, unknown, string | null][] = [
    ["builder", at(p, "provenance", "runDetails", "builder", "id"), workflow],
    ["run", at(p, "provenance", "runDetails", "metadata", "invocationId"), claimOf(oids, OID.invocation)],
  ];
  const apart = provenance.filter(([, said, signed]) => signed === null || said !== signed).map(([name]) => `the provenance names another ${name} than the certificate`);
  if (apart.length > 0) return no(...apart);
  const deps = at(p, "provenance", "buildDefinition", "resolvedDependencies");
  const file = Array.isArray(deps) ? deps.find((d) => at(d, "name") === "workflow") : undefined;
  if (at(file, "digest", "gitCommit") !== claimOf(oids, OID.configDigest)) return no("the provenance names another workflow commit than the certificate");
  // 6. What the statement says about the log is what the bundle holds.
  const log = p["log"];
  if (log !== "public" && log !== "private" && log !== "none") return no("the statement does not say which log holds it");
  if ((log === "none") !== (logged === 0)) return no(`the statement says its log is ${log}, and the bundle holds ${logged} log ${logged === 1 ? "entry" : "entries"}`);
  // 7. The label, under a definition this verifier knows.
  if (p["label_definition_version"] !== LABEL_DEFINITION_VERSION) return no(`the label definition is version ${JSON.stringify(p["label_definition_version"])}, and this Loki knows version ${LABEL_DEFINITION_VERSION}`);
  const label = strOf(p["label"]) ?? "none";
  const said = p["limit"] ?? null;
  const limit = said === null || typeof said === "string" ? said : JSON.stringify(said); // only null is "no limit": anything else keeps the label from passing
  const lines = [
    `pull request: ${pins.repo}#${String(at(p, "pull_request", "number"))}`,
    `commit: ${covered} (base ${String(p["base"])})`,
    `signed by: ${workflow} on ${ATTEST_EVENT}`,
    `run: ${String(at(p, "provenance", "runDetails", "metadata", "invocationId"))}`,
    `log: ${log === "public" ? "Sigstore's public log" : log === "private" ? "the log of the repository's own Sigstore" : "none, a time stamp only (the repository chose no log)"}`,
  ];
  return { verdict: "VERIFIED", reasons: [], label, limit, lines };
}

/** True for a file that holds a Sigstore bundle, whatever it is called. */
function isSigstoreFile(path: string): boolean {
  try {
    if (!statSync(path).isFile() || statSync(path).size > MAX_FILE) return false;
    const j = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isRec(j) && typeof j["mediaType"] === "string" && j["mediaType"].startsWith("application/vnd.dev.sigstore.bundle");
  } catch {
    return false;
  }
}

const PIN_FLAGS = ["--repo", "--branch", "--commit", "--trusted-root"] as const;
export const STATEMENT_USAGE = "loki verify FILE --repo OWNER/NAME --branch DEFAULT_BRANCH --commit SHA [--trusted-root FILE]";
/** `loki verify FILE --repo O/R --branch B --commit SHA`: an attested statement. Null when the arguments ask for something else. Exit: 0 the statement
 *  holds and its label is VERIFIED with no limit, 1 it does not hold, 2 it could not be checked, 4 it holds and the label is another one. */
export async function statementCmd(args: readonly string[], rec: ExplainRec): Promise<number | null> {
  const err = (m: string): number => (process.stderr.write(`loki verify: ${m}\n`), 2);
  const values: Partial<Record<(typeof PIN_FLAGS)[number], string>> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const flag = PIN_FLAGS.find((f) => a === f || a.startsWith(`${f}=`));
    if (flag === undefined) {
      rest.push(a);
      continue;
    }
    const value = a === flag ? args[++i] : a.slice(flag.length + 1);
    if (value === undefined || value === "" || value.startsWith("-") || values[flag] !== undefined) return err(`${flag} takes one value. Usage: ${STATEMENT_USAGE}`);
    values[flag] = value;
  }
  const pinned = Object.keys(values).length > 0;
  const file = rest[0];
  if (!pinned && !(file !== undefined && isSigstoreFile(file))) return null;
  const { "--repo": repo, "--branch": branch, "--commit": commit, "--trusted-root": rootFile } = values;
  if (rest.length !== 1 || file === undefined) return err(`name one statement file. Usage: ${STATEMENT_USAGE}`);
  if (repo === undefined || branch === undefined || commit === undefined) return err(`say what you are about to trust: the repository, its default branch and the commit. A statement cannot vouch for those itself. Usage: ${STATEMENT_USAGE}`);
  if (!REPO.test(repo) || !SHA.test(commit) || /[\s@]/.test(branch)) return err(`--repo is OWNER/NAME, --branch a branch name and --commit a full commit id. Usage: ${STATEMENT_USAGE}`);
  let text: string;
  try {
    if (statSync(file).size > MAX_FILE) return err(`${file} is too large to be a statement`);
    text = readFileSync(file, "utf8");
  } catch {
    return err(`cannot read ${file}`);
  }
  let root: Rec;
  let r: StatementResult;
  try {
    root = rootFile === undefined ? await publicTarget("trusted_root.json") : (JSON.parse(readFileSync(rootFile, "utf8")) as Rec);
    r = await verifyPrStatement(text, { repo, branch, commit }, root);
  } catch (e) {
    const why = rootFile === undefined ? `Sigstore's public keys could not be read (${plainError(e)}). Offline, pass them with --trusted-root FILE` : `${rootFile} is not a Sigstore trusted root (${plainError(e)})`;
    process.stdout.write(`statement: ${file}\nverdict: UNCHECKED\n  ${why}\n`);
    rec.verdict = "UNCHECKED";
    rec.reasons = [why];
    return 2;
  }
  rec.verdict = r.verdict;
  rec.reasons = r.reasons;
  process.stdout.write(`statement: ${file}\n`);
  if (r.verdict !== "VERIFIED") {
    process.stdout.write(`verdict: ${r.verdict}\n${r.reasons.map((x) => `  ${x}\n`).join("")}`);
    return 1;
  }
  const good = r.label === "VERIFIED" && r.limit === null;
  if (!good) rec.verdict = `NOT VERIFIED (label ${r.label})`;
  process.stdout.write(`verdict: ${good ? "VERIFIED" : `NOT VERIFIED (the statement is genuine and its label is ${r.label}${r.limit === null ? "" : `, limited: ${r.limit}`})`}\n${r.lines.map((l) => `${l}\n`).join("")}`);
  return good ? 0 : 4;
}

const ATTEST_USAGE = "Usage: loki verify-pr attest --from verify-pr-result.json --out DIR\nThe sign job of the workflow `loki verify-pr init --attest` writes runs this. It signs nothing anywhere else.\n";
/** `loki verify-pr attest`: reads the check's result as data and writes DIR/loki-statement.sigstore.json, signed as this job. Exit 0 when it was signed or there is
 *  nothing to sign (said in one line), 1 when signing was refused or failed, 2 usage. */
export async function runAttest(args: readonly string[], out: (s: string) => void, err: (s: string) => void, env: NodeJS.ProcessEnv): Promise<number> {
  const from = args[0] === "--from" ? args[1] : undefined;
  const dir = args[2] === "--out" ? args[3] : undefined;
  if (from === undefined || dir === undefined || args.length !== 4) return (err(ATTEST_USAGE), 2);
  const refuse = (why: string): number => (err(`loki verify-pr attest: nothing was signed: ${why}\n`), 1);
  const ctx = runContext(env);
  if ("error" in ctx) return refuse(ctx.error);
  const { readResultFile } = await import("../commands/verify_pr.ts");
  if (!existsSync(from)) return refuse("the check left no result");
  const bytes = readFileSync(from, "utf8");
  const res = readResultFile(bytes);
  if (res === null) return refuse(`${from} is not a verify-pr result`);
  if (res.blocked) return (out("No statement: the check could not run, so there is no label to sign.\n"), 0);
  const problem = resultProblem(res, ctx);
  if (problem !== null) return refuse(problem);
  const choice = chooseSigstore(ctx.visibility, env["LOKI_SIGSTORE_CONFIG"] ?? "");
  if ("refused" in choice) return refuse(choice.refused);
  let signed: string;
  try {
    signed = await signPrStatement(buildPrStatement(res, bytes, ctx, choice.log), choice.config);
  } catch (e) {
    return refuse(plainError(e));
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, PR_STATEMENT_FILE), signed);
  out(`Signed: ${res.verdict} for commit ${ctx.headSha} (log: ${choice.log}).\nCheck it: loki verify ${PR_STATEMENT_FILE} --repo ${ctx.repo} --branch ${ctx.defaultBranch} --commit ${ctx.headSha}\n`);
  return 0;
}

/** Actions binds this read-only job's check to GITHUB_SHA. A skipped job on a PR must have a different name. */
export function queueJob(version: string, bun: string, runner = "ubuntu-latest", token = "GH_TOKEN"): string {
  return `  queue:
    name: \${{ github.event_name == 'merge_group' && 'Loki verify' || 'Queue only' }}
    if: github.event_name == 'merge_group'
    runs-on: ${runner}
    timeout-minutes: 60
    permissions: { contents: read, pull-requests: read, issues: read }
    steps:
      - name: Install Loki Mode
        run: |
          cd "$RUNNER_TEMP"
          npm install --prefix "$RUNNER_TEMP/loki" --no-audit --no-fund loki-mode@${version} bun@${bun}
          echo "$RUNNER_TEMP/loki/node_modules/.bin" >> "$GITHUB_PATH"
      - name: Check the combined revision
        env:
          ${token}: \${{ github.token }}
          LOKI_CONTROL: '0'
          LOKI_TELEMETRY_DISABLED: 'true'
          LOKI_VPR_IMAGE: \${{ vars.LOKI_VPR_IMAGE }}
        run: |
          cd "$RUNNER_TEMP"
          export GH_HOST="\${GITHUB_SERVER_URL#https://}"
          loki verify-pr merge-group
`;
}

/** The workflow `loki verify-pr init --attest` writes. The `loki` job is the same check as without it; `sign` is apart from it, holds only the job's identity,
 *  checks out nothing and runs no pull request code. */
export function attestedWorkflow(version: string, bunVersion: string, requireVerified: boolean): string {
  return `# Loki verify, with a signed statement: runs a pull request's checks in a container, posts the "Loki verify" check and signs the result.
# Written by \`loki verify-pr init --attest\`. How it works: https://github.com/asklokesh/loki-mode/blob/main/docs/verify-pr.md
# This file runs from the default branch, so a pull request cannot change it. Never add a step that checks out or runs the pull request's code:
# the check fetches it as data and runs it only inside a container with no network and no token.
name: Loki verify
on:
  ${ATTEST_EVENT}:
    types: [opened, synchronize, reopened, edited] # edited: the branch it targets may have changed
  merge_group: # a merge queue waits for the required check on its own commit; the queue job answers it
permissions: {}
jobs:
  loki:
    if: github.event_name == 'pull_request_target'
    permissions: { contents: read, pull-requests: read, issues: read, checks: write }
    uses: asklokesh/loki-mode/.github/workflows/loki-verify-pr.yml@v${version}
${requireVerified ? "    with: { require-verified: true }\n" : ""}  sign:
    needs: loki
    if: \${{ !cancelled() && needs.loki.result != 'cancelled' && github.event_name == '${ATTEST_EVENT}' }} # a newer push stops the check of the older commit
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      id-token: write # this job's identity, which the signature is bound to. Nothing else
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: '22'
      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2
        with:
          bun-version: ${bunVersion}
          no-cache: true
      - name: Install Loki Mode
        run: npm install -g loki-mode@${version}
      - uses: actions/download-artifact@v4
        continue-on-error: true # no result (the check died early): the next step says so
        with:
          name: loki-verify-result
          path: \${{ runner.temp }}/loki
      - name: Sign the result
        env:
          LOKI_CONTROL: '0'
          LOKI_TELEMETRY_DISABLED: 'true'
          # Empty for a public repository. A private one needs its own Sigstore here, or nothing is signed.
          LOKI_SIGSTORE_CONFIG: \${{ vars.LOKI_SIGSTORE_CONFIG }}
        run: loki verify-pr attest --from "$RUNNER_TEMP/loki/verify-pr-result.json" --out "$RUNNER_TEMP/loki"
      - uses: actions/upload-artifact@v4
        with:
          name: loki-statement
          path: \${{ runner.temp }}/loki/${PR_STATEMENT_FILE}
          if-no-files-found: ignore
          retention-days: 90
${queueJob(version, bunVersion)}`;
}
