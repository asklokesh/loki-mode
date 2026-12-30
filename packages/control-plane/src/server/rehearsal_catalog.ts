// No existing Hub module owns the isolated release catalog or its create-only file effect.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, privateReport } from "../../../../loki-ts/src/util/atomic.ts";
import { parseOnce } from "../../../../loki-ts/src/util/receipt_signer.ts";
import { SHIP_ID } from "../../../../loki-ts/src/ship/ledger.ts";
import type { LocalOutcomeBinding } from "../../../../loki-ts/src/ship/business_outcome.ts";
import type { LocalOutcomeCorrection } from "./routes/programs.ts";
import { awayStore, currentActor } from "./actor.ts";
import { tenancyOn } from "../db/tenancy.ts";
import { queueOn } from "./routes/queue.ts";

const metric = "rehearsal_manifest_available";
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v) && !/^0+$/.test(v);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const refuse = (): never => { throw new Error("The local catalog or its original release is unavailable."); };
const identity = (path: string, dir: boolean) => {
  const s = lstatSync(path, { bigint: true });
  if (s.uid !== BigInt(process.getuid!()) || realpathSync(path) !== path ||
      (dir ? !s.isDirectory() || (s.mode & 0o7777n) !== 0o700n :
        !s.isFile() || s.nlink !== 1n || (s.mode & 0o7777n) !== 0o600n)) refuse();
  return String(s.dev) + ":" + String(s.ino);
};

const staging = (dir: string, body: Buffer) =>
  join(dir, ".release-" + createHash("sha256").update(body).digest("hex"));

// A crash between link and unlink can leave both names. Only the exact
// reserved manifest and its own staging name can corroborate that effect.
// Never follow, clean up or adopt another link during readback.
function linkedManifest(dir: string, dest: string, body: Buffer) {
  if (body.length > 16384 || !constants.O_NONBLOCK) return false;
  const tmp = staging(dir, body);
  const fd = openSync(dest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = fstatSync(fd, { bigint: true });
    const same = (s: typeof first) => s.isFile() && s.dev === first.dev && s.ino === first.ino && s.nlink === 2n &&
      s.uid === BigInt(process.getuid!()) && (s.mode & 0o7777n) === 0o600n && s.size === BigInt(body.length) &&
      s.ctimeNs === first.ctimeNs && s.mtimeNs === first.mtimeNs;
    const pair = () => same(fstatSync(fd, { bigint: true })) && same(lstatSync(tmp, { bigint: true })) &&
      same(lstatSync(dest, { bigint: true })) && realpathSync(tmp) === tmp && realpathSync(dest) === dest;
    if (!pair()) return false;
    const bytes = Buffer.alloc(body.length + 1);
    return readSync(fd, bytes, 0, bytes.length, 0) === body.length && pair() && bytes.subarray(0, body.length).equals(body);
  } finally { closeSync(fd); }
}

// A same-directory hard link publishes complete bytes without replacing an existing file.
function publish(dir: string, dest: string, body: Buffer, authorized: () => boolean) {
  const tmp = staging(dir, body);
  if (!authorized()) refuse();
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd, { bigint: true });
    const ours = () => {
      const s = lstatSync(tmp, { bigint: true, throwIfNoEntry: false });
      return s?.dev === file.dev && s.ino === file.ino;
    };
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
      if (!privateReport(tmp, 16384).equals(body) || !authorized() || !ours()) refuse();
      linkSync(tmp, dest);
    } finally { if (ours()) unlinkSync(tmp); }
    const parent = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally { closeSync(fd); }
}

/** Boot-time owner opt-in. An absent or changed enrollment is not a reason
 * to stop the rest of the Hub. No directory is created by this adapter. */
export function rehearsalCatalog(pin: string): LocalOutcomeCorrection | undefined {
  if (!digest(pin) || !process.getuid || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) return;
  try {
    const root = join(process.env.HOME || homedir(), ".loki", "rehearsal-catalog");
    const file = join(root, "enrollment.json");
    const enabled = () => process.env.LOKI_HUB_REHEARSAL_CATALOG_SHA256 === pin &&
      process.env.LOKI_HUB_GOALS === "1" && queueOn(process.env) && tenancyOn(process.env);
    if (!enabled()) return;
    const rootId = identity(root, true), fileId = identity(file, false);
    const enrolled = () => {
      if (identity(root, true) !== rootId || identity(file, false) !== fileId) refuse();
      const bytes = privateReport(file, 8192);
      if (createHash("sha256").update(bytes).digest("hex") !== pin) refuse();
      return bytes;
    };
    const config = parseOnce(new TextDecoder("utf-8", { fatal: true }).decode(enrolled()), "local catalog");
    if (!isRecord(config) || config.schema !== "loki.rehearsal-catalog/1" ||
        config.metric !== metric || !digest(config.installation_sha256)) return;
    const dir = join(root, config.installation_sha256), dirId = identity(dir, true), dest = join(dir, "release.json");
    const same = () => {
      if (!enabled() || currentActor()?.kind !== "owner" || awayStore.getStore() || process.env.LOKI_E10_STAGE) return false;
      enrolled();
      return identity(dir, true) === dirId;
    };
    const read = (expected?: Buffer) => {
      if (!same()) refuse();
      const entry = lstatSync(dest, { throwIfNoEntry: false });
      if (!entry) return "pending";
      if (!expected || !entry.isFile()) return "conflict";
      if (entry.nlink === 2) return linkedManifest(dir, dest, expected) && same() ? "applied" : "conflict";
      identity(dest, false);
      return privateReport(dest, 16384).equals(expected) && same() ? "applied" : "conflict";
    };
    return (scope, source) => {
      try {
        if (!source || !same() || !source.current()) return;
        const { org, item, assignment_sha256, boundary: b, measurement: m } = source;
        const { receipt, program, target, environment, expectation_sha256, boundary_sha256, miss, miss_sha256 } = scope;
        const { installation_sha256, release_sha256, expectation: e, move: move_id } = b;
        const fields = { org, item, program, target, environment, assignment_sha256, move_id, installation_sha256,
          release_sha256, expectation_sha256, boundary_sha256, miss, miss_sha256, metric };
        if (!isDeepStrictEqual(config, { schema: "loki.rehearsal-catalog/1", ...fields }) ||
            b.scope !== "rehearsal" || b.predecessor || b.target !== target || b.environment !== environment ||
            (environment !== "preview" && environment !== "staging") ||
            b.expectation_sha256 !== expectation_sha256 || b.boundary_sha256 !== boundary_sha256 ||
            e.metric !== metric || e.direction !== "increase" || e.baseline !== 0 || e.target !== 1 ||
            !e.observer || e.observer.target !== target || e.observer.environment !== environment ||
            b.goal_sha256.slice(0, 16) !== program || receipt.program !== program || receipt.target !== target ||
            receipt.environment !== environment || receipt.rehearsed !== true || receipt.assignment_sha256 !== assignment_sha256 ||
            receipt.move_id !== move_id || receipt.protected_sha256 !== release_sha256 || receipt.composite_sha256 !== b.composite_sha256 ||
            m.scope !== "rehearsal" || m.move !== move_id || m.installation_sha256 !== installation_sha256 ||
            m.goal_sha256 !== b.goal_sha256 || m.target !== target || m.environment !== environment || m.composite_sha256 !== b.composite_sha256 ||
            m.release_sha256 !== release_sha256 || m.boundary_sha256 !== boundary_sha256 || m.expectation_sha256 !== expectation_sha256 ||
            m.record !== miss || m.sha256 !== miss_sha256 || m.value !== 0 || m.incident?.miss !== miss ||
            m.incident.miss_sha256 !== miss_sha256 || m.incident.state === "target_restored") return;
        const members = source.members.map(({ repo, head, tree, archive_sha256 }) => ({ repo, head, tree, archive_sha256 }));
        if (receipt.scope_kind === "paired_receiver" ? members.length !== 1 || !digest(receipt.receiver_sha256) :
            receipt.scope_kind !== undefined || environment !== "staging" || !digest(receipt.workspace_sha256) ||
            members.length < 2 || members.length > 32) return;
        const subject_sha256 = hash(["loki.catalog-subject/1", pin, rootId, dirId, fields, members]);
        const adjustment = { subject_sha256, service_evidence_sha256: hash(["missing", subject_sha256, miss_sha256]),
          adjustment_sha256: hash(["create-release.json", subject_sha256]) };
        const reference = "catalog:" + subject_sha256.slice(0, 24);
        const manifest = (action_sha256: string, hold: string, repair: string) => Buffer.from(JSON.stringify({
          schema: "loki.rehearsal-manifest/1", ...fields, enrollment_sha256: pin, members, action_sha256, hold, repair, reference,
        }) + "\n");
        const { effect, repair } = m.incident;
        if ((repair || effect) && (!effect || !repair || repair.by !== "owner" || repair.reference !== reference ||
            !digest(effect.action_sha256) || !SHIP_ID.test(effect.hold) || !SHIP_ID.test(repair.record))) return;
        const status = read(effect && repair ? manifest(effect.action_sha256, effect.hold, repair.record) : undefined);
        if (status === "conflict" || (status === "pending" &&
            (effect?.state === "applied" || !(Date.parse(m.expires_at) > Date.now())))) return;
        return { enrollment_sha256: pin, description: "Create the missing local release manifest for this rehearsal installation",
          reference, adjustment, open(grant) {
            const valid = (action: string, link: LocalOutcomeBinding) => action === grant.action_sha256 &&
              digest(action) && link.action_sha256 === action && link.miss === miss && link.reference === reference &&
              link.repair === grant.repair && SHIP_ID.test(link.repair) && SHIP_ID.test(link.hold) &&
              (!effect || (action === effect.action_sha256 && link.hold === effect.hold && link.repair === repair?.record)) &&
              grant.current() && source.current() && same();
            return { adjustment_sha256: adjustment.adjustment_sha256,
              read(action, link) {
                if (!valid(action, link)) return "conflict";
                return read(manifest(action, link.hold, link.repair));
              },
              applyOnce(action, link) {
                if (grant.mode !== "apply" || status !== "pending") refuse();
                publish(dir, dest, manifest(action, link.hold, link.repair),
                  () => valid(action, link) && link.current() && same() && Date.parse(m.expires_at) > Date.now());
              },
            };
          } };
      } catch { return; }
    };
  } catch { return; }
}
