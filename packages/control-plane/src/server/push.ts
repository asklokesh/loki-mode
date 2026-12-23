// Sends a notice to a browser that is closed, by the open Web Push standard. The notice has no body, so nothing about the work passes through
// the push service of the browser. New file: nothing else sends to a closed browser.
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { webcrypto } from "node:crypto";
import { join } from "node:path";
import { addressRefusal } from "../../../../loki-ts/src/integrations/events_out.ts";

export interface VapidKeys { publicKey: string; privateKey: webcrypto.JsonWebKey }

const b64 = (b: ArrayBuffer | Uint8Array | string): string => Buffer.from(b as Uint8Array).toString("base64url");
const EC = { name: "ECDSA", namedCurve: "P-256" } as const;

/** The key pair of this Hub, made once and kept as a file only its owner can read. */
export async function vapidKeys(dir: string): Promise<VapidKeys> {
  const file = join(dir, "loki-push-key.json");
  const read = (): VapidKeys => {
    chmodSync(file, 0o600);
    return JSON.parse(readFileSync(file, "utf8")) as VapidKeys;
  };
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const pair = await crypto.subtle.generateKey(EC, true, ["sign", "verify"]);
  const made: VapidKeys = {
    publicKey: b64(await crypto.subtle.exportKey("raw", pair.publicKey)),
    privateKey: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as webcrypto.JsonWebKey,
  };
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, JSON.stringify(made), { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  return read();
}

/** The signed header of RFC 8292: the audience is the origin of the endpoint, and it ends after twelve hours. */
export async function vapidHeader(endpoint: string, keys: VapidKeys, subject: string): Promise<string> {
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject };
  const signed = `${b64(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey("jwk", keys.privateKey, EC, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signed));
  return `vapid t=${signed}.${b64(sig)}, k=${keys.publicKey}`;
}

/** Why an endpoint may not be sent to, or null: https and a public host only. */
export async function endpointRefusal(endpoint: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "the address is not a URL";
  }
  if (u.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return "the address must be https and public";
  return addressRefusal(endpoint);
}

export async function sendPush(sub: { endpoint: string }, keys: VapidKeys, subject: string): Promise<{ ok: boolean; gone: boolean; why: string | null }> {
  try {
    const no = await endpointRefusal(sub.endpoint);
    if (no) return { ok: false, gone: false, why: no };
    const headers = { TTL: "86400", authorization: await vapidHeader(sub.endpoint, keys, subject) };
    const r = await fetch(sub.endpoint, { method: "POST", headers, redirect: "manual" });
    if (r.status >= 200 && r.status < 300) return { ok: true, gone: false, why: null };
    const gone = r.status === 404 || r.status === 410;
    return { ok: false, gone, why: gone ? "this device no longer takes notices" : `the push service of the browser answered ${r.status}` };
  } catch {
    return { ok: false, gone: false, why: "the push service of the browser could not be reached" };
  }
}
