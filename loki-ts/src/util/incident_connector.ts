// The deployment ledger and the Hub share enrollment, but neither owns the private socket to a separately operated App.
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { request, type IncomingMessage, type RequestListener } from "node:http";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Obj } from "../engine10/types.ts";
import { paymentIncidentScope, privateReport, type PaymentIncidentScope } from "../ship/ledger.ts";
import { currentIncidentProvider, incidentProviderPin, type IncidentProvider, type IncidentProviderScope } from "./code_host.ts";
import { parseOnce, signedRecordProblem } from "./receipt_signer.ts";

type Enrollment = Readonly<{ scope: PaymentIncidentScope; viewers: readonly string[]; digest: string }>;
export type IncidentAuthority = Readonly<{ socket: string; current(): Enrollment | undefined }>;

const digest = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const record = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const time = (v: unknown): number => {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)) return NaN;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : NaN;
};

/** One explicitly enrolled installation per private directory. The key pin is supplied separately.
 * Do not provision a key, inspect App credentials or open a socket when reading the enrollment. */
export function openIncidentAuthority(dir: string, keyPin: string): IncidentAuthority | undefined {
  if (!hex(keyPin) || !isAbsolute(dir) || typeof process.getuid !== "function" || process.platform === "win32") return;
  const uid = process.getuid();
  function directory() {
    const st = lstatSync(dir);
    return st.isDirectory() && st.uid === uid && (st.mode & 0o777) === 0o700 && realpathSync(dir) === dir ? st : undefined;
  }
  try {
    const initial = directory();
    if (!initial) return;
    const unchanged = () => {
      const st = directory();
      return st?.dev === initial.dev && st.ino === initial.ino;
    };
    function current(): Enrollment | undefined {
      try {
        if (!unchanged()) return;
        const pem = privateReport(join(dir, "operator.pem"), 4096);
        if (digest(pem) !== keyPin || !pem.toString("ascii").startsWith("-----BEGIN PUBLIC KEY-----")) return;
        const key = createPublicKey(pem);
        if (key.asymmetricKeyType !== "ed25519") return;
        const raw = privateReport(join(dir, "enrollment.json"), 64 * 1024);
        const doc = parseOnce(new TextDecoder("utf-8", { fatal: true }).decode(raw), "incident enrollment");
        if (!record(doc) || Object.keys(doc).length !== 6 || doc.schema !== "loki.incident-enrollment/1" ||
            signedRecordProblem(doc, "incident enrollment", key)) return;
        const scope = paymentIncidentScope(doc.scope), viewers = doc.viewers, now = Date.now();
        if (!scope || !incidentProviderPin(scope) || !Array.isArray(viewers) || !viewers.length ||
            viewers.some(v => typeof v !== "string" || !v || v.trim() !== v || /[\x00-\x1f\x7f]/.test(v)) ||
            new Set(viewers).size !== viewers.length || !(time(doc.issued_at) <= now && now < time(doc.expires_at)) ||
            !unchanged()) return;
        return { scope, viewers, digest: digest(raw) };
      } catch { return; }
    }
    const original = current();
    if (!original) return;
    return {
      socket: join(dir, "incident.sock"),
      current: () => {
        const active = current();
        return active?.digest === original.digest ? active : undefined;
      },
    };
  } catch { return; }
}

/** Environment options locate an operator enrollment. They cannot supply its claims or request a grant. */
export function configuredIncidentAuthority(env: NodeJS.ProcessEnv): IncidentAuthority | undefined {
  const dir = env.LOKI_INCIDENT_DIR, pin = env.LOKI_INCIDENT_KEY_SHA256;
  return dir && pin ? openIncidentAuthority(dir, pin) : undefined;
}

/** Select only an explicitly named audience. The Hub also checks the live session, project and team. */
export function incidentReaderOptions(authority: IncidentAuthority) {
  return {
    incidentProvider: incidentConnectorProvider(authority),
    incidentEnrollment(viewer: Readonly<{ org: string | null; user: string | null; host: string; repo: string }>) {
      const row = authority.current();
      if (!row || row.scope.repo !== viewer.repo || row.scope.host !== viewer.host) return null;
      if (viewer.org === null && viewer.user === null) return row.viewers.includes("owner") ? row.scope : null;
      return viewer.org === row.scope.org && viewer.user && viewer.user !== "owner" && row.viewers.includes(viewer.user) ? row.scope : null;
    },
  };
}

const route = "/v1/incident-identity";
const limit = 2048;
async function packet(stream: IncomingMessage): Promise<Obj | undefined> {
  if (stream.headers["content-type"] !== "application/json" || stream.headers["transfer-encoding"] ||
      stream.headers["content-encoding"]) return;
  const length = Number(stream.headers["content-length"]);
  if (!Number.isInteger(length) || length <= 0 || length > limit) return;
  const chunks: Buffer[] = [];
  let used = 0;
  for await (const chunk of stream) {
    used += chunk.length;
    if (used > length) return;
    chunks.push(chunk);
  }
  if (!stream.complete || used !== length) return;
  const value = parseOnce(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), "incident identity");
  return record(value) ? value : undefined;
}

/** One bounded request for the pinned provider identity only. No Hub identity, team, journal or token crosses the socket. */
export function incidentConnectorHandler(authority: IncidentAuthority, provider: IncidentProvider): RequestListener {
  return async (req, res) => {
    const refuse = () => { res.writeHead(403, { "Cache-Control": "no-store", Connection: "close" }); res.end(); };
    try {
      if (req.method !== "POST" || req.url !== route) return refuse();
      const msg = await packet(req), enrolled = authority.current();
      if (!msg || !enrolled || !hex(msg.nonce)) return refuse();
      const identity = incidentProviderPin(enrolled.scope);
      const answer = { nonce: msg.nonce, enrollment_sha256: enrolled.digest, identity };
      if (!identity || !isDeepStrictEqual(msg, answer) || !await currentIncidentProvider(provider, identity) ||
          authority.current()?.digest !== enrolled.digest || res.destroyed) return refuse();
      const body = JSON.stringify(answer);
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
        "Cache-Control": "no-store", Connection: "close" });
      res.end(body);
    } catch { if (!res.headersSent) refuse(); else res.destroy(); }
  };
}

/** Connect only to the local, owner-controlled socket. Missing, expired or replaced services never fall back to HTTP. */
export function incidentConnectorProvider(authority: IncidentAuthority): IncidentProvider {
  return async (expected, signal) => {
    const enrolled = authority.current(), identity = enrolled && incidentProviderPin(enrolled.scope);
    if (!enrolled || !identity || signal.aborted || !isDeepStrictEqual(expected, identity)) return null;
    try {
      const socket = lstatSync(authority.socket);
      if (!socket.isSocket() || socket.uid !== process.getuid?.()) return null;
      const question = { nonce: randomBytes(32).toString("hex"), enrollment_sha256: enrolled.digest, identity };
      const body = JSON.stringify(question);
      if (Buffer.byteLength(body) > limit) return null;
      return await new Promise<IncidentProviderScope | null>(resolve => {
        const req = request({ socketPath: authority.socket, method: "POST", path: route, agent: false, signal,
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), Connection: "close" } },
        async res => {
          try {
            if (res.statusCode !== 200 || !isDeepStrictEqual(await packet(res), question) || signal.aborted ||
                authority.current()?.digest !== enrolled.digest) return resolve(null);
            const last = lstatSync(authority.socket);
            resolve(last.isSocket() && socket.dev === last.dev && socket.ino === last.ino ? identity : null);
          } catch { resolve(null); }
          finally { res.destroy(); }
        });
        req.on("error", () => resolve(null));
        req.setTimeout(5000, () => req.destroy());
        req.end(body);
      });
    } catch { return null; }
  };
}
