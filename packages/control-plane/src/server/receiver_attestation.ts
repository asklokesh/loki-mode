// No existing Hub reader owns the signed proof for a receiver without a local checkout.
import { createHash, createPublicKey } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { receiverDigest } from "../../../../loki-ts/src/plan/record.ts";
import { isRecord, privateReport } from "../../../../loki-ts/src/util/atomic.ts";
import { cleanHost } from "../../../../loki-ts/src/util/code_host.ts";
import { parseOnce, signedRecordProblem } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { USER_ID } from "../db/tenancy.ts";

export type ReceiverOutput = Readonly<{
  item: string; program: string; assignment_sha256: string; integrated_head: string;
  result_sha256: string; composite_sha256: string; finished_at: string;
}>;
export type ReceiverProof = Readonly<{ report_sha256: string; observed_at: string; expires_at: string }>;
export type ReceiverAttestation = Readonly<{
  org: string; project: string; host: string; repo: string; requester: string; scope_action: number;
  reader: string; reader_scope_action: number; receiver: string; head: string; base_ref: string;
  installation_sha256: string; observer_sha256: string;
  enrollment_sha256: string; receiver_sha256: string; reader_key_sha256: string;
  current(): boolean;
  peer(): ReceiverProof | undefined;
  joint(output: ReceiverOutput): ReceiverProof | undefined;
}>;

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digest = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
const commit = (v: unknown): v is string => typeof v === "string" && /^(?!0+$)[a-f0-9]{40}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9][a-z0-9-]{0,39}$/.test(v);
const user = (v: unknown): v is string => typeof v === "string" && USER_ID.test(v) && v !== "owner";
const repoName = (v: unknown): v is string => typeof v === "string" &&
  /^[a-z0-9_][a-z0-9_.-]{0,99}\/[a-z0-9_][a-z0-9_.-]{0,99}$/.test(v) && !v.endsWith(".git");
const action = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const stamp = (v: unknown): v is string => typeof v === "string" && v.length === 24 &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const decode = (bytes: Buffer) => parseOnce(new TextDecoder("utf-8", { fatal: true }).decode(bytes), "receiver proof");

/** This is a file witness only. The Hub must corroborate operator and reader
 * grants, observer independence and the exact original output on every use.
 * Report bytes may rotate without changing the enrolled identity. */
export function configuredReceiverAttestation(): ReceiverAttestation | undefined {
  const enrollment_sha256 = process.env.LOKI_HUB_RECEIVER_ATTESTATION_SHA256;
  if (!digest(enrollment_sha256) || !process.getuid) return;
  try {
    const uid = process.getuid();
    const dir = join(process.env.HOME || homedir(), ".loki", "receiver-attestation");
    const folder = () => {
      const s = lstatSync(dir, { bigint: true });
      if (!s.isDirectory() || (s.mode & 0o7777n) !== 0o700n || s.uid !== BigInt(uid) || realpathSync(dir) !== dir)
        throw new Error("Private receiver directory unavailable.");
      return String(s.dev) + ":" + String(s.ino);
    };
    const original = folder();
    const read = (name: string) => {
      const file = join(dir, name);
      if (folder() !== original || (lstatSync(file).mode & 0o7777) !== 0o600)
        throw new Error("Private receiver evidence unavailable.");
      return privateReport(file, 8192);
    };
    const current = () => {
      try { return process.env.LOKI_HUB_RECEIVER_ATTESTATION_SHA256 === enrollment_sha256 &&
        sha(read("enrollment.json")) === enrollment_sha256; }
      catch { return false; }
    };
    const initial = read("enrollment.json");
    if (sha(initial) !== enrollment_sha256) return;
    const doc = decode(initial);
    if (!isRecord(doc) || doc.schema !== "loki.receiver-enrollment/1" || Object.keys(doc).length !== 15) return;
    const { org, project, host, repo, requester, scope_action, reader, reader_scope_action, receiver,
      head, base_ref, installation_sha256, public_key, observer_sha256 } = doc;
    if (!id(org) || !id(project) || typeof host !== "string" || cleanHost(host) !== host ||
        new URL("https://" + host).host !== host || !repoName(repo) || !repoName(receiver) || repo === receiver ||
        !user(requester) || !user(reader) || requester === reader || !action(scope_action) ||
        !action(reader_scope_action) || scope_action === reader_scope_action || !commit(head) ||
        typeof base_ref !== "string" || !base_ref.startsWith("refs/heads/") || base_ref.length > 255 ||
        base_ref.includes("..") || !base_ref.slice(11).split("/").every(part =>
          /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) && !part.endsWith(".") && !part.endsWith(".lock")) ||
        !digest(installation_sha256) || !digest(public_key) || !digest(observer_sha256)) return;
    const bytes = Buffer.from(public_key, "hex"), reader_key_sha256 = sha(bytes);
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: bytes.toString("base64url") } });
    const receiver_sha256 = receiverDigest(host, receiver, base_ref, head);
    const report = (output: ReceiverOutput | null): ReceiverProof | undefined => {
      try {
        if (!current()) return;
        const name = output ? "joint-" + output.assignment_sha256 + ".json" : "peer.json";
        const raw = read(name), value = decode(raw);
        if (!isRecord(value) || !isRecord(value.signature)) return;
        const { observed_at, expires_at, signature } = value;
        if (!stamp(observed_at) || !stamp(expires_at) || Object.keys(signature).length !== 3 ||
            typeof signature.sig !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature.sig) ||
            Buffer.from(signature.sig, "base64url").toString("base64url") !== signature.sig ||
            !isDeepStrictEqual(value, { schema: "loki.receiver-attestation/1", phase: output ? "joint" : "peer",
              enrollment_sha256, receiver_sha256, installation_sha256, reader_scope_action, observed_at, expires_at,
              passed: true, ...output, signature }) || signedRecordProblem(value, "receiver attestation", key) ||
            !raw.equals(read(name)) || !current()) return;
        const seen = Date.parse(observed_at), end = Date.parse(expires_at), now = Date.now();
        if (seen > now || end <= now || end - seen > 300_000 || (output && seen <= Date.parse(output.finished_at))) return;
        return Object.freeze({ report_sha256: sha(raw), observed_at, expires_at });
      } catch { return; }
    };
    if (!current()) return;
    return Object.freeze({ org, project, host, repo, requester, scope_action, reader, reader_scope_action,
      receiver, head, base_ref, installation_sha256, observer_sha256, enrollment_sha256, receiver_sha256, reader_key_sha256,
      current, peer: () => report(null),
      joint(output: ReceiverOutput) {
        if (!output) return;
        const { item, program, assignment_sha256, integrated_head, result_sha256, composite_sha256, finished_at } = output;
        if (typeof item !== "string" || !/^q-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(item) ||
            typeof program !== "string" || !/^[a-f0-9]{16}$/.test(program) || !digest(assignment_sha256) ||
            !commit(integrated_head) || !digest(result_sha256) || !digest(composite_sha256) || !stamp(finished_at)) return;
        return report({ item, program, assignment_sha256, integrated_head, result_sha256, composite_sha256, finished_at });
      },
    });
  } catch { return; }
}
