import "./home-guard.ts";
// The forge set for attested statements (#994) and the pull request half of the conformance set (#995). A stand-in GitHub (the identity token a run
// gets) and a stand-in Sigstore (certificate authority, log, time stamps: @sigstore/mock, which maps the token's claims into the certificate as the
// real authority does) run in this process. Honest statements are signed by the real `loki verify-pr attest`; a forger signs whatever it likes with
// the identity GitHub gives its own run. Every statement is then checked by the real `loki verify` on a clean machine: an empty HOME, no repository.
// Usage: bun attest-forge.ts <repo root> <scratch dir>            prints "PASS <leg>" or "FAIL <leg>: <why>"
//        bun attest-forge.ts <repo root> <scratch dir> --sdk-proof  only the signed Hub and SDK checks
//        bun attest-forge.ts <repo root> <scratch dir> --write DIR   also writes the statements, the trusted root and the case list (the shipped set)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.argv[2]!;
const SCRATCH = process.argv[3]!;
const WRITE = process.argv[4] === "--write" ? process.argv[5]! : null;
const lib = (p: string): string => join(ROOT, "loki-ts/node_modules/@sigstore", p);
const mock = await import(lib("mock/dist/index.js"));
const { generateKeyPair } = await import(lib("mock/dist/util/key.js"));
const { TrustedRoot, HashAlgorithm, PublicKeyDetails } = await import(lib("protobuf-specs/dist/index.js"));
const S = await import(join(ROOT, "loki-ts/src/features/pr_statement.ts"));

type Rec = Record<string, unknown>;
const out: string[] = [];
const pass = (n: string): void => void out.push(`PASS ${n}`);
const fail = (n: string, why: string): void => void out.push(`FAIL ${n}: ${why}`);
const check = (n: string, good: boolean, why: string): void => (good ? pass(n) : fail(n, why));

// ---- the stand-ins ----
interface Sigstore { url: string; root: Rec; config: (o?: { log?: boolean }) => string; stop: () => void }
let claims: Rec = {};
async function startSigstore(): Promise<Sigstore> {
  const keys = generateKeyPair("prime256v1");
  const ctlog = await mock.initializeCTLog(keys);
  const ca = await mock.initializeCA(keys, ctlog);
  const tlog = await mock.initializeTLog("https://log.example.com", keys);
  const tsa = await mock.initializeTSA(keys);
  tsa.getCurrentTime = () => new Date(Math.floor(Date.now() / 1000) * 1000); // whole seconds: the stand-in drops a trailing zero of the milliseconds, and the verifier then reads no time
  const hex = (b: Buffer): { algorithm: string; value: string } => ({ algorithm: "sha256", value: createHash("sha256").update(b).digest("hex") });
  /** The real log keeps digests and the signatures of what it is sent, never the statement. */
  const log = tlog.log.bind(tlog);
  tlog.log = (sent: { apiVersion: string; kind: string; spec: { proposedContent: { envelope: string; verifiers: string[] } } }) => {
    const { envelope, verifiers } = sent.spec.proposedContent;
    const e = JSON.parse(envelope) as { payload: string; signatures: { sig: string }[] };
    return log({ apiVersion: sent.apiVersion, kind: sent.kind, spec: { envelopeHash: hex(Buffer.from(envelope)), payloadHash: hex(Buffer.from(e.payload, "base64")), signatures: e.signatures.map((x, i) => ({ signature: x.sig, verifier: verifiers[i] })) } });
  };
  const handlers = [mock.fulcioHandler(ca, { subjectClaim: "san" }), mock.rekorHandler(tlog), mock.tsaHandler(tsa)];
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path === "/token") return Response.json({ value: `${b64({ alg: "none", typ: "JWT" })}.${b64({ iss: "https://token.actions.githubusercontent.com", sub: "repo:x", aud: "sigstore", ...claims })}.${b64("stand-in")}` });
      const handler = handlers.find((h) => h.path === path);
      if (!handler) return new Response("not here", { status: 404 });
      const r = await handler.fn(await req.text());
      return new Response(r.response, { status: r.statusCode, headers: { "content-type": r.contentType ?? "text/plain" } });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const validFor = { start: new Date(Date.now() - 86_400_000) };
  const key = { rawBytes: tlog.publicKey, keyDetails: PublicKeyDetails.PKIX_ECDSA_P256_SHA_256, validFor };
  const at = "https://log.example.com"; // the log signs its checkpoints under this name
  const subject = { commonName: "stand-in", organization: "loki test" };
  const der = (c: ArrayBufferView): { rawBytes: Buffer } => ({ rawBytes: Buffer.from(c.buffer, c.byteOffset, c.byteLength) });
  const root = TrustedRoot.toJSON({
    mediaType: "application/vnd.dev.sigstore.trustedroot+json;version=0.1",
    tlogs: [{ baseUrl: at, hashAlgorithm: HashAlgorithm.SHA2_256, publicKey: key, logId: { keyId: createHash("sha256").update(tlog.publicKey).digest() }, checkpointKeyId: undefined, operator: "" }],
    ctlogs: [{ baseUrl: at, hashAlgorithm: HashAlgorithm.SHA2_256, publicKey: { ...key, rawBytes: ctlog.publicKey }, logId: { keyId: Buffer.from(ctlog.logID) }, checkpointKeyId: undefined, operator: "" }],
    certificateAuthorities: [{ subject, uri: at, certChain: { certificates: [der(ca.rootCertificate)] }, validFor, operator: "" }],
    timestampAuthorities: [{ subject, uri: at, certChain: { certificates: [der(tsa.intCertificate), der(tsa.rootCertificate)] }, validFor, operator: "" }],
  }) as Rec;
  const service = (u: string): Rec => ({ url: u, majorApiVersion: 1, validFor: { start: "2026-01-01T00:00:00Z" }, operator: "stand-in" });
  const config = (o: { log?: boolean } = {}): string =>
    JSON.stringify({
      mediaType: "application/vnd.dev.sigstore.signingconfig.v0.2+json",
      caUrls: [service(url)],
      oidcUrls: [],
      rekorTlogUrls: o.log === false ? [] : [service(url)],
      tsaUrls: [service(`${url}/api/v1/timestamp`)],
      ...(o.log === false ? {} : { rekorTlogConfig: { selector: "ANY" } }),
      tsaConfig: { selector: "ANY" },
    });
  return { url, root, config, stop: () => server.stop(true) };
}
const sigstore = await startSigstore();
const evil = await startSigstore();

// ---- the repository, the pull request and the identities GitHub gives ----
const REPO = "acme/shop";
const BRANCH = "main";
const A = "a".repeat(40);
const B = "b".repeat(40);
const BASE = "c".repeat(40);
const WORKFLOW_SHA = "d".repeat(40);
const FILE = ".github/workflows/loki-verify.yml";
/** The claims of a run of `file` at `ref` on `event`: what decides them is GitHub, not the workflow's text. */
function identity(o: { repo?: string; file?: string; ref?: string; event?: string; run?: string; runner?: string; sha?: string; visibility?: string } = {}): Rec {
  const repo = o.repo ?? REPO;
  const ref = o.ref ?? `refs/heads/${BRANCH}`;
  const workflow = `${repo}/${o.file ?? FILE}@${ref}`;
  const sha = o.sha ?? WORKFLOW_SHA;
  return {
    san: `https://github.com/${workflow}`, job_workflow_ref: workflow, job_workflow_sha: sha, workflow_ref: workflow, workflow_sha: sha, workflow: "Loki verify", repository: repo, repository_id: "42",
    repository_owner: repo.split("/")[0], repository_owner_id: "7", repository_visibility: o.visibility ?? "public", ref, sha, event_name: o.event ?? "pull_request_target", runner_environment: o.runner ?? "github-hosted",
    run_id: o.run ?? "1001", run_attempt: "1",
  };
}
const shown = { id: "npx vitest run tests/add.test.ts > adds", reading: "task-check", author: "task", before: "assertion", standin: "not needed", after: "pass", statement: null, rests_on: null, kept_lines_ran: null }; // the record the last rule judges again (util/label_gate.ts)
const result = (o: Rec = {}): Rec => ({ proof: { candidates: [shown] }, verdict: "VERIFIED", reasons: [], pr: { repo: REPO, number: 7 }, base: BASE, head: A, checks: ["npx vitest run tests/add.test.ts"], criteria: 1, blocked: false, issues: [{ ref: `${REPO}#3`, author: "owner", association: "OWNER", updatedAt: null, trusted: true }], notes: [], source: "issue", image: "node:22-bookworm@sha256:00", ...o });

// ---- the two real commands ----
let n = 0;
async function loki(args: string[], env: Record<string, string>): Promise<{ rc: number; text: string }> {
  const home = join(SCRATCH, `clean-${++n}`);
  mkdirSync(home, { recursive: true });
  const p = Bun.spawn(["bash", join(ROOT, "bin/loki"), ...args], { cwd: home, env: { PATH: process.env["PATH"] ?? "", HOME: home, TMPDIR: process.env["TMPDIR"] ?? "/tmp", LOKI_CONTROL: "0", LOKI_TELEMETRY_DISABLED: "true", LOKI_NO_UPDATE_CHECK: "1", CI: "true", ...env }, stdout: "pipe", stderr: "pipe" });
  const [o, e, rc] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { rc, text: o + e };
}
/** The sign job: the result as an artifact, the event file GitHub writes, and the job's identity. */
async function signJob(o: { result?: Rec; id?: Rec; head?: string; fork?: boolean; visibility?: string; config?: string | null } = {}): Promise<{ rc: number; text: string; bundle: string | null }> {
  const dir = join(SCRATCH, `job-${++n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verify-pr-result.json"), JSON.stringify(o.result ?? result()));
  const event = { repository: { default_branch: BRANCH, visibility: o.visibility ?? "public", private: (o.visibility ?? "public") !== "public" }, pull_request: { number: 7, head: { sha: o.head ?? A, repo: { full_name: o.fork ? "stranger/shop" : REPO, fork: o.fork === true } }, base: { sha: BASE } } };
  writeFileSync(join(dir, "event.json"), JSON.stringify(event));
  const id = o.id ?? identity();
  claims = id;
  const config = o.config === null ? {} : { LOKI_SIGSTORE_CONFIG: o.config ?? sigstore.config() };
  const r = await loki(["verify-pr", "attest", "--from", join(dir, "verify-pr-result.json"), "--out", dir], {
    GITHUB_EVENT_PATH: join(dir, "event.json"), GITHUB_REPOSITORY: String(id["repository"]), GITHUB_REPOSITORY_ID: "42", GITHUB_SERVER_URL: "https://github.com", GITHUB_EVENT_NAME: String(id["event_name"]),
    GITHUB_WORKFLOW_REF: String(id["workflow_ref"]), GITHUB_WORKFLOW_SHA: String(id["workflow_sha"]), GITHUB_RUN_ID: String(id["run_id"]), GITHUB_RUN_ATTEMPT: "1", ACTIONS_ID_TOKEN_REQUEST_URL: `${sigstore.url}/token?v=1`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "stand-in", ...config,
  });
  const file = join(dir, S.PR_STATEMENT_FILE);
  return { ...r, bundle: existsSync(file) ? readFileSync(file, "utf8") : null };
}
/** A forger's own job: any statement, signed with the identity GitHub gives that job. */
async function forge(id: Rec, change: (s: Rec, p: Rec) => void = () => {}, o: { by?: Sigstore; log?: string; config?: string; res?: Rec; prNumber?: number } = {}): Promise<string> {
  const ctx = { repo: String(id["repository"]), repoId: "42", visibility: "public", defaultBranch: String(id["ref"]).replace(/^refs\/heads\//, ""), workflowRef: String(id["workflow_ref"]), workflowSha: String(id["workflow_sha"]), event: String(id["event_name"]), runId: String(id["run_id"]), runAttempt: "1", prNumber: o.prNumber ?? 7, headSha: A };
  const res = o.res ?? result();
  const statement = S.buildPrStatement(res, JSON.stringify(res), ctx, o.log ?? "private") as Rec;
  change(statement, statement["predicate"] as Rec);
  claims = id;
  const by = o.by ?? sigstore;
  process.env["ACTIONS_ID_TOKEN_REQUEST_URL"] = `${by.url}/token?v=1`;
  process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"] = "stand-in";
  return (await S.signPrStatement(statement, JSON.parse(o.config ?? by.config()))) as string;
}
const edited = (bundle: string, change: (b: Rec) => void): string => {
  const b = JSON.parse(bundle) as Rec;
  change(b);
  return `${JSON.stringify(b)}\n`;
};
const payloadOf = (b: Rec): { env: Rec; statement: Rec } => {
  const env = b["dsseEnvelope"] as Rec;
  return { env, statement: JSON.parse(Buffer.from(env["payload"] as string, "base64").toString()) as Rec };
};

// ---- the cases ----
interface Case { name: string; valid: boolean; exit: number; shows: string; bytes: string; pins?: { repo?: string; branch?: string; commit?: string }; says: string }
const cases: Case[] = [];
const add = (c: Case): void => void cases.push(c);
const must = (job: { rc: number; text: string; bundle: string | null }, what: string): string => {
  if (job.bundle === null || job.rc !== 0) {
    fail(`${what} is signed`, `rc ${job.rc}: ${job.text.slice(0, 300)}`);
    return "{}";
  }
  return job.bundle;
};

// Exercise the authenticated Hub path with a fresh signed decision, keeping
// the original conformance cases and their bytes independent of the SDK.
{
  const { createApp } = await import(join(ROOT, "packages/control-plane/src/server/app.ts"));
  const { prDecision, checkRunFor } = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
  const { AutonomiClient } = await import(join(ROOT, "sdk/typescript/dist/index.js"));
  const input = result({ merge: { state: "clean", head: A, target: BASE, tree: B } });
  const decision = prDecision(input);
  const record = { ...input, decision }, text = JSON.stringify(record);
  const bundle = await forge(identity(), undefined, { res: record });
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const permalink = "https://github.com/acme/shop/runs/1";
  const ref = { orgId: "one", head: A, base: BASE, check: permalink, bundle, sha256: digest(bundle), result: text, resultSha256: digest(text) };
  const agentInput = { ...input, pr: { repo: REPO, number: 8 } };
  const agentDecision = prDecision(agentInput), agentRecord = { ...agentInput, decision: agentDecision };
  const agentBundle = await forge(identity({ run: "1002" }), undefined, { res: agentRecord, prNumber: 8 });
  const agentText = JSON.stringify(agentRecord), agentPermalink = "https://github.com/acme/shop/runs/2";
  const agentRef = { ...ref, check: agentPermalink, bundle: agentBundle, sha256: digest(agentBundle), result: agentText, resultSha256: digest(agentText) };
  let currentAgent = agentRef;
  const token = "sdk-test-token";
  const hub = createApp({ dbPath: ":memory:", repoDir: SCRATCH, token, loopbackOnly: true,
    prProofSource: { orgId: "one", repo: REPO, branch: BRANCH, root: sigstore.root, current: async (pr: number) => pr === 7 ? ref : pr === 8 ? currentAgent : null } });
  const local = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, server) => hub.app.fetch(req, server) });
  try {
    const client = new AutonomiClient({ baseUrl: "http://127.0.0.1:" + local.port, token });
    const read = () => client.getPrDecision(REPO, 7, A, BASE, permalink);
    const got = await read();
    check("a signed current decision reaches the SDK through the Hub", got.outcome === "verified" && JSON.stringify(got) === JSON.stringify(decision), JSON.stringify(got));
    const readAgent = () => client.getPrDecision(REPO, 8, A, BASE, agentPermalink);
    const agent = await readAgent();
    check("equivalent human and agent stand-ins yield matching signed decisions with separate evidence",
      agent.outcome === got.outcome && agent.basis === got.basis && agent.head === got.head && agent.base === got.base &&
      agent.evidence_ref !== got.evidence_ref && JSON.stringify(agent) === JSON.stringify(agentDecision), JSON.stringify([got, agent]));
    currentAgent = { ...ref, check: agentPermalink };
    check("one pull request cannot reuse another pull request's signed result", (await readAgent()).outcome === "unknown", "cross-PR replay");
    currentAgent = { ...agentRef, base: B };
    check("the prior agent decision does not apply after a target move", (await readAgent()).outcome === "unknown", "stale target");
    ref.result += " ";
    ref.resultSha256 = digest(ref.result);
    check("a changed result cannot inherit a signed decision", (await read()).outcome === "unknown", "the signed digest must match");
  } finally { local.stop(true); }
  // Start the real server with a private evidence directory and a read-only
  // gh stand-in. Every request must re-read the current pull and check.
  const dir = join(SCRATCH, "sdk-proof"), prDir = join(dir, "7"), bin = join(SCRATCH, "sdk-bin");
  mkdirSync(prDir, { recursive: true, mode: 0o700 });
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const put = (file: string, value: string) => writeFileSync(file, value, { mode: 0o600 });
  const config = join(dir, "source.json"), file = join(prDir, "verify-pr-result.json");
  put(config, JSON.stringify({ orgId: "main", repo: REPO, branch: BRANCH, root: sigstore.root }));
  put(file, text);
  put(join(prDir, S.PR_STATEMENT_FILE), bundle);
  const posted = checkRunFor(input);
  const checkRun = { ...posted, status: "COMPLETED", externalId: posted.external_id, text: posted.output.text, completedAt: new Date().toISOString(), permalink };
  const pageInfo = { hasNextPage: false };
  const checkSuites = { pageInfo, nodes: [{ checkRuns: { pageInfo, nodes: [checkRun] } }] };
  const pullRequest = { number: 7, state: "OPEN", headRefOid: A, baseRefName: BRANCH, baseRef: { target: { oid: BASE } },
    commits: { nodes: [{ commit: { oid: A, checkSuites } }] } };
  const response = { data: { repository: { nameWithOwner: REPO, defaultBranchRef: { name: BRANCH }, pullRequest } } };
  const view = join(bin, "view.json");
  const save = () => put(view, JSON.stringify(response));
  save();
  writeFileSync(join(bin, "gh"), '#!/bin/sh\n[ "$1 $2 $3 $4" = "api graphql --hostname github.com" ] || exit 1\ncat "$VIEW"\n', { mode: 0o700 });
  const startup = async (enabled: boolean) => {
    const home = join(SCRATCH, enabled ? "enabled" : "disabled");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "--config=/dev/null", join(ROOT, "packages/control-plane/src/server/serve.ts")], {
      cwd: home, stdout: "pipe", stderr: "pipe", env: { PATH: bin + ":/usr/bin:/bin", HOME: home, TMPDIR: SCRATCH, VIEW: view,
        PORT: "0", LOKI_CONTROL_TOKEN: token, LOKI_TENANCY: "1", LOKI_NO_UPDATE_CHECK: "1", CI: "true",
        ...(enabled ? { LOKI_CONTROL_PR_PROOF_DIR: dir } : {}) },
    });
    try {
      const reader = child.stdout.getReader(), decoder = new TextDecoder();
      let lines = "", address: string | undefined;
      while (!address) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Hub did not start: " + await new Response(child.stderr).text());
        lines += decoder.decode(chunk.value);
        address = /loki-control listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(lines)?.[1];
      }
      const client = new AutonomiClient({ baseUrl: address, token });
      const read = () => client.getPrDecision(REPO, 7, A, BASE, permalink);
      if (!enabled) {
        check("startup leaves proof lookup off by default", (await read()).outcome === "unknown", "unconfigured lookup");
        return;
      }
      check("startup reads the current signed decision", (await read()).outcome === "verified", "configured lookup");
      const path = "/v1/verify-pr/proof?" + new URLSearchParams({ repo: REPO, pr: "7", head: A, base: BASE, check: permalink, decision: "1" });
      check("startup requires authentication", (await fetch(address + path)).status === 401, "unauthenticated request");
      checkRun.status = "IN_PROGRESS";
      save();
      check("a running check cannot reuse an old decision", (await read()).outcome === "unknown", "unfinished check");
      checkRun.status = "COMPLETED";
      save();
      pullRequest.baseRef.target.oid = B;
      save();
      check("a moved target blocks the next lookup", (await read()).outcome === "unknown", "stale base");
      pullRequest.baseRef.target.oid = BASE;
      save();
      put(file, text + " ");
      check("startup rejects changed result bytes", (await read()).outcome === "unknown", "wrong digest");
      put(file, text);
      put(config, JSON.stringify({ orgId: "other", repo: REPO, branch: BRANCH, root: sigstore.root }));
      check("startup rejects a replaced trust configuration", (await read()).outcome === "unknown", "changed source");
    } finally { child.kill(); await child.exited; }
  };
  await startup(false);
  await startup(true);
}
if (process.argv[4] === "--sdk-proof") {
  sigstore.stop();
  evil.stop();
  console.log(out.join("\n"));
  process.exit(out.some(line => line.startsWith("FAIL ")) ? 1 : 0);
}
const honest = must(await signJob(), "an honest same-repository pull request");
add({ name: "honest-same-repository", valid: true, exit: 0, shows: "an honest pull request from a branch of the repository", bytes: honest, says: "verdict: VERIFIED" });
add({ name: "honest-fork", valid: true, exit: 0, shows: "an honest pull request from a fork", bytes: must(await signJob({ fork: true }), "an honest fork pull request"), says: "verdict: VERIFIED" });
add({ name: "no-log", valid: true, exit: 0, shows: "a private repository whose own Sigstore keeps no log: a time stamp only, and the statement says so", bytes: must(await signJob({ visibility: "private", config: sigstore.config({ log: false }), id: identity({ visibility: "private" }) }), "a private repository with no log"), says: "log: none, a time stamp only" });
add({ name: "label-tested", valid: false, exit: 4, shows: "a genuine statement whose label is TESTED, which is not VERIFIED", bytes: must(await signJob({ result: result({ verdict: "TESTED", source: "pr-tests" }) }), "a TESTED result"), says: "label is TESTED" });
add({ name: "label-limited", valid: false, exit: 4, shows: "a genuine VERIFIED against another branch than the default one, which the label's limit says", bytes: must(await signJob({ result: result({ limit: "it targets release/1, not the default branch" }) }), "a limited result"), says: "limited: it targets release/1" });
add({ name: "label-limit-not-text", valid: false, exit: 4, shows: "a genuine VERIFIED whose limit is not a text: only null means there is none", bytes: await forge(identity(), (_s, p) => void (p["limit"] = { branch: "release/1" })), says: "limited:" });

// 1. The pull request edits the caller workflow. Its copy runs with the pull request's ref and event, whatever it does in it.
const caller = "a pull request that edits the caller workflow";
add({ name: "forge-caller-edited", valid: false, exit: 1, shows: `${caller}: its own copy signs a VERIFIED statement`, bytes: await forge(identity({ ref: "refs/pull/7/merge", event: "pull_request" })), says: "signed by another workflow" });
add({ name: "forge-caller-edited-says-main", valid: false, exit: 1, shows: `${caller}, and whose statement claims the default branch`, bytes: await forge(identity({ ref: "refs/pull/7/merge", event: "pull_request" }), (_s, p) => {
  const honestP = payloadOf(JSON.parse(honest) as Rec).statement["predicate"] as Rec;
  p["provenance"] = honestP["provenance"];
}), says: "signed by another workflow" });
add({ name: "forge-caller-on-push", valid: false, exit: 1, shows: "a branch of the repository whose copy of the workflow runs on push", bytes: await forge(identity({ ref: "refs/heads/feature", event: "push" })), says: "signed by another workflow" });
add({ name: "forge-tag-named-like-the-branch", valid: false, exit: 1, shows: "a tag named like the default branch", bytes: await forge(identity({ ref: "refs/tags/main", event: "push" })), says: "signed by another workflow" });
add({ name: "forge-event", valid: false, exit: 1, shows: "the default branch's file started by another event than the pinned one", bytes: await forge(identity({ event: "workflow_dispatch" })), says: "signed by another event" });
add({ name: "forge-other-workflow", valid: false, exit: 1, shows: "another workflow of the same default branch", bytes: await forge(identity({ file: ".github/workflows/release.yml" })), says: "signed by another workflow" });
add({ name: "forge-own-repository", valid: false, exit: 1, shows: "the forger's own repository, with the same file on its default branch", bytes: await forge(identity({ repo: "stranger/shop" }), (_s, p) => void (p["pull_request"] = { repository: REPO, number: 7 })), says: "signed by another workflow" });
add({ name: "forge-own-runner", valid: false, exit: 1, shows: "a run on somebody's own machine, which can be changed before the job starts", bytes: await forge(identity({ runner: "self-hosted" })), says: "signed by another runner" });

// 2. The pull request posts its own check: a green check or a file with the statement's name is not a statement.
const post = "a pull request that posts its own check";
add({ name: "forge-own-check-result", valid: false, exit: 1, shows: `${post} and uploads a result file as the statement`, bytes: `${JSON.stringify(result())}\n`, says: "not a Sigstore bundle" });
add({ name: "forge-own-check-run", valid: false, exit: 1, shows: `${post}: the green check run itself`, bytes: `${JSON.stringify({ name: "Loki verify", head_sha: A, external_id: "loki-verify/1 VERIFIED", status: "completed", conclusion: "success" })}\n`, says: "not a Sigstore bundle" });
add({ name: "forge-own-authority", valid: false, exit: 1, shows: "a statement with every name right, signed under the forger's own certificate authority", bytes: await forge(identity(), () => {}, { by: evil }), says: "the signature does not hold" });

// 3. A VERIFIED result made to count for another commit.
const other = "a VERIFIED statement for one commit shown for another";
add({ name: "forge-replayed-for-another-commit", valid: false, exit: 1, shows: other, bytes: honest, pins: { commit: B }, says: `the statement is for commit ${A}, not ${B}` });
add({ name: "forge-commit-edited", valid: false, exit: 1, shows: "the same statement with the commit changed after signing", bytes: edited(honest, (b) => {
  const { env, statement } = payloadOf(b);
  env["payload"] = Buffer.from(JSON.stringify(statement).replaceAll(A, B)).toString("base64");
}), pins: { commit: B }, says: "the signature does not hold" });
add({ name: "forge-subject-apart-from-head", valid: false, exit: 1, shows: "a subject that names another commit than the checked head", bytes: await forge(identity(), (s) => void (s["subject"] = [{ name: `git+commit:${B}`, digest: { gitCommit: B } }])), pins: { commit: B }, says: "does not name one commit" });
add({ name: "forge-two-subjects", valid: false, exit: 1, shows: "a second subject added beside the checked commit", bytes: await forge(identity(), (s) => void (s["subject"] = [{ name: "x", digest: { gitCommit: A } }, { name: "y", digest: { gitCommit: B } }])), says: "does not name one commit" });
add({ name: "forge-replayed-for-another-repository", valid: false, exit: 1, shows: "a genuine statement shown for another repository", bytes: honest, pins: { repo: "acme/billing" }, says: "signed by another workflow" });

// 4. The rest of the specification's steps.
add({ name: "label-edited", valid: false, exit: 1, shows: "a TESTED label changed to VERIFIED after signing", bytes: edited(cases.find((c) => c.name === "label-tested")!.bytes, (b) => {
  const { env, statement } = payloadOf(b);
  (statement["predicate"] as Rec)["label"] = "VERIFIED";
  env["payload"] = Buffer.from(JSON.stringify(statement)).toString("base64");
}), says: "the signature does not hold" });
add({ name: "log-entry-removed", valid: false, exit: 1, shows: "the log entry taken out of a statement that says it is logged", bytes: edited(honest, (b) => void ((b["verificationMaterial"] as Rec)["tlogEntries"] = [])), says: "the bundle holds 0 log entries" });
add({ name: "log-not-stated", valid: false, exit: 1, shows: "a statement that does not say which log holds it", bytes: await forge(identity(), (_s, p) => void delete p["log"]), says: "does not say which log" });
add({ name: "no-time", valid: false, exit: 1, shows: "neither a log entry nor a time stamp, so nothing shows when it was signed", bytes: edited(honest, (b) => {
  const m = b["verificationMaterial"] as Rec;
  m["tlogEntries"] = [];
  m["timestampVerificationData"] = { rfc3161Timestamps: [] };
}), says: "the signature does not hold" });
add({ name: "provenance-of-another-run", valid: false, exit: 1, shows: "provenance that names another run than the certificate", bytes: await forge(identity(), (_s, p) => void (((p["provenance"] as Rec)["runDetails"] as Rec)["metadata"] = { invocationId: "https://github.com/acme/shop/actions/runs/1/attempts/1" })), says: "names another run" });
add({ name: "provenance-of-another-builder", valid: false, exit: 1, shows: "provenance that names another builder than the certificate", bytes: await forge(identity(), (_s, p) => void (((p["provenance"] as Rec)["runDetails"] as Rec)["builder"] = { id: "https://github.com/acme/shop/.github/workflows/x.yml@refs/heads/main" })), says: "names another builder" });
add({ name: "provenance-of-another-workflow-commit", valid: false, exit: 1, shows: "provenance that names another commit of the workflow than the certificate", bytes: await forge(identity(), (_s, p) => {
  const def = (p["provenance"] as Rec)["buildDefinition"] as Rec;
  (def["resolvedDependencies"] as Rec[])[0]!["digest"] = { gitCommit: B };
}), says: "names another workflow commit" });
add({ name: "label-version-unknown", valid: false, exit: 1, shows: "a label under a definition the verifier does not know", bytes: await forge(identity(), (_s, p) => void (p["label_definition_version"] = 99)), says: "label definition is version 99" });
add({ name: "other-predicate", valid: false, exit: 1, shows: "a signed statement of another kind", bytes: await forge(identity(), (s) => void (s["predicateType"] = "https://slsa.dev/provenance/v1")), says: "of another kind" });

// ---- each case through `loki verify` ----
const rootFile = join(SCRATCH, "trusted-root.json");
writeFileSync(rootFile, `${JSON.stringify(sigstore.root, null, 2)}\n`);
const pinsOf = (c: Case): { repo: string; branch: string; commit: string } => ({ repo: REPO, branch: BRANCH, commit: A, ...c.pins });
for (const c of cases) {
  const file = join(SCRATCH, `${c.name}.json`);
  writeFileSync(file, c.bytes);
  const p = pinsOf(c);
  const r = await loki(["verify", file, "--repo", p.repo, "--branch", p.branch, "--commit", p.commit, "--trusted-root", rootFile], {});
  const quiet = c.exit === 0 || !/^verdict: VERIFIED/m.test(r.text);
  check(`${c.valid ? "verifies" : "does not verify"}: ${c.shows}`, r.rc === c.exit && r.text.includes(c.says) && quiet, `rc ${r.rc}, wanted ${c.exit} and "${c.says}": ${r.text.slice(0, 500)}`);
}
if (WRITE !== null) {
  mkdirSync(WRITE, { recursive: true });
  writeFileSync(join(WRITE, "trusted-root.json"), `${JSON.stringify(sigstore.root, null, 2)}\n`);
  const ascii = (t: string): string => t.replace(/[\u0080-\uffff]/g, (x) => `\\u${x.charCodeAt(0).toString(16).padStart(4, "0")}`); // a log signs its checkpoint with a dash this repository does not allow in a file
  for (const c of cases) writeFileSync(join(WRITE, `${c.name}.json`), ascii(c.bytes));
  const list = cases.map((c) => ({ file: `pull-request/${c.name}.json`, statement: "pull-request", valid: c.valid, exit: c.exit, shows: c.shows, verify: { ...pinsOf(c), trusted_root: "pull-request/trusted-root.json" } }));
  writeFileSync(join(WRITE, "cases.json"), `${JSON.stringify(list, null, 2)}\n`);
}

// ---- what the sign job refuses, and what it never prints ----
const refused = async (name: string, says: string, o: Parameters<typeof signJob>[0]): Promise<void> => {
  const r = await signJob(o);
  check(name, r.rc === 1 && r.bundle === null && r.text.includes(says), `rc ${r.rc}, bundle ${r.bundle !== null}: ${r.text.slice(0, 400)}`);
};
await refused("the sign job refuses a result for another commit than the run's", "this run is for", { head: B });
await refused("the sign job refuses a result for another pull request", `this run is for ${REPO}#7`, { result: result({ pr: { repo: REPO, number: 8 } }) });
await refused("the sign job refuses to run on a pull_request event", "only pull_request_target", { id: identity({ event: "pull_request", ref: "refs/pull/7/merge" }) });
await refused("the sign job refuses a workflow that is not the default branch's", "accepted only from", { id: identity({ ref: "refs/heads/feature" }) });
await refused("a private repository without its own Sigstore is not signed, and the reason is said", "would publish its name and commits for good", { visibility: "private", config: null });
await refused("an internal repository counts as private", "the repository is internal", { visibility: "internal", config: null });
await refused("a private repository is never sent to the public Sigstore, also when the setting names it", "names the public Sigstore", { visibility: "private", config: sigstore.config().replaceAll(sigstore.url, "https://fulcio.sigstore.dev") });
for (const host of ["fulcio.sigstore.dev.", "fulcio.sigstage.dev"]) await refused(`a private repository is never sent to the public Sigstore as ${host}`, "names the public Sigstore", { visibility: "private", config: sigstore.config().replaceAll(sigstore.url, `https://${host}`) });
await refused("a Sigstore address that is not https is refused", "must be https", { visibility: "private", config: sigstore.config().replaceAll(sigstore.url, "http://sigstore.example.com") });
await refused("a certificate authority that cannot be reached signs nothing, and no token is printed", "nothing was signed", { config: sigstore.config().replaceAll(sigstore.url, "http://127.0.0.1:9") });
const blocked = await signJob({ result: result({ verdict: "NOT PROVEN", blocked: true }) });
check("a check that could not run has no label, so nothing is signed and the job passes", blocked.rc === 0 && blocked.bundle === null && blocked.text.includes("No statement"), `rc ${blocked.rc}: ${blocked.text.slice(0, 300)}`);
const priv = await signJob({ visibility: "private", id: identity({ visibility: "private" }) });
check("a private repository's own log is stated on the statement", priv.bundle !== null && (payloadOf(JSON.parse(priv.bundle) as Rec).statement["predicate"] as Rec)["log"] === "private", priv.text.slice(0, 300));

// ---- what `loki verify` asks for and says when it cannot check ----
const honestFile = join(SCRATCH, "honest-same-repository.json");
const bare = await loki(["verify", honestFile], {});
check("a statement is never verified without the repository, branch and commit", bare.rc === 2 && bare.text.includes("say what you are about to trust") && !bare.text.includes("verdict: VERIFIED"), `rc ${bare.rc}: ${bare.text.slice(0, 300)}`);
const noRoot = await loki(["verify", honestFile, "--repo", REPO, "--branch", BRANCH, "--commit", A, "--trusted-root", honestFile], {});
check("a file that is not a trusted root is UNCHECKED, not a verdict", noRoot.rc !== 0 && !noRoot.text.includes("verdict: VERIFIED"), `rc ${noRoot.rc}: ${noRoot.text.slice(0, 300)}`);
const cut = await loki(["verify", honestFile, "--repo", REPO, "--branch", BRANCH, "--commit", A], { LOKI_AIRGAP: "true" });
check("with LOKI_AIRGAP set nothing is fetched: UNCHECKED, and it names --trusted-root", cut.rc === 2 && cut.text.includes("LOKI_AIRGAP is set, so nothing was fetched") && cut.text.includes("--trusted-root FILE"), `rc ${cut.rc}: ${cut.text.slice(0, 300)}`);

// ---- the workflow itself: which file runs, what each job may do, and that no job touches the pull request's code ----
type Job = { needs?: string; if?: string; uses?: string; permissions?: Rec; steps?: { uses?: string; run?: string; env?: Rec }[] };
const { initWorkflow } = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
const attested = Bun.YAML.parse(initWorkflow("1.2.3", { attest: true })) as { on: Rec; permissions: Rec; jobs: Record<string, Job> };
const reusable = Bun.YAML.parse(readFileSync(join(ROOT, ".github/workflows/loki-verify-pr.yml"), "utf8")) as { on: Rec; permissions: Rec; jobs: Record<string, Job> };
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sign = attested.jobs["sign"]!;
const steps = [...Object.values(attested.jobs), ...Object.values(reusable.jobs)].flatMap((j) => j.steps ?? []);
const scripts = steps.map((s) => s.run ?? "");
check("the attested file runs from the default branch: pull_request_target and the merge queue only", same(Object.keys(attested.on), ["pull_request_target", "merge_group"]) && same(attested.permissions, {}), JSON.stringify(attested.on));
check("the sign job is a job of its own after the check, and holds the job's identity and nothing else", same(Object.keys(attested.jobs), ["loki", "sign", "queue"]) && sign.needs === "loki" && same(sign.permissions, { "id-token": "write" }), JSON.stringify(sign.permissions));
check("a check that a newer push stopped is not signed and leaves no failed job", (sign.if ?? "").includes("needs.loki.result != 'cancelled'"), String(sign.if));
check("the check's jobs never hold the signing identity", [attested.jobs["loki"]!, attested.jobs["queue"]!, ...Object.values(reusable.jobs)].every((j) => !("id-token" in (j.permissions ?? {}))), "id-token outside sign");
check("the job that handles the pull request reads only", same(reusable.jobs["verify"]!.permissions, { contents: "read", "pull-requests": "read", issues: "read" }), JSON.stringify(reusable.jobs["verify"]!.permissions));
check("no job of either file checks out a repository", steps.every((s) => !/checkout/i.test(s.uses ?? "")) && scripts.every((s) => !/\bgit (?:clone|checkout|fetch|pull)\b/.test(s)), "a checkout step");
check("the sign job reads the check's result as data: its scripts hold no expression and name nothing of the pull request", (sign.steps ?? []).every((s) => !(s.run ?? "").includes("${{") && !/github\.event|head/.test(JSON.stringify(s))), "an expression in a script");
check("the reusable check accepts the default branch's event in both jobs", ["verify", "report"].every((j) => (reusable.jobs[j]!.if ?? "").includes("github.event_name == 'pull_request_target'")), "an if without it");
check("the signed file name, the workflow file and the event are the ones the verifier pins", JSON.stringify(sign).includes(S.PR_STATEMENT_FILE) && S.ATTEST_WORKFLOW === FILE && S.ATTEST_EVENT in attested.on, "names differ");

sigstore.stop();
evil.stop();
process.stdout.write(`${out.join("\n")}\nFORGE-DONE\n`);
process.exit(0);
