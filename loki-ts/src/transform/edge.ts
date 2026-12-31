// transform/edge.ts: what an old service answers at its HTTP edge, recorded once and replayed against the new one, in any language.
// New file: nothing else records a service at its HTTP edge (capture.ts calls functions and runs programs).
// The cases file stays on this machine. No request or answer header is kept except the request's content type, so no credential header or cookie
// is ever written; paths and bodies are masked with the masking capture.ts uses, and the new answer is masked the same way before it is compared.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import { redactDeep } from "../util/redact.ts";
import { canonicalJson } from "../util/receipt_signer.ts";
import { sha256 } from "./record.ts";

export interface EdgeCase { method: string; path: string; body: string; status: number; answer: string; type?: string; /** what the old service answered when it was asked the same again, kept only when that differs */ again?: string }
export interface EdgeResult { cases: number; same: number; differ: number; first_diff: string | null; /** each field left out of the comparison, because the old service changes it by itself */ varied: string[] }

const mask = (s: string): string => redactDeep(s) as string;
const HOP = new Set(["host", "connection", "keep-alive", "content-length", "transfer-encoding", "accept-encoding", "upgrade", "expect", "te", "trailer", "proxy-authorization"]);

/** Bytes as text; bytes that are not UTF-8 text as their hash, so two binary answers still compare. */
function asText(data: Buffer): string {
  const s = data.toString("utf8");
  return Buffer.from(s, "utf8").equals(data) ? mask(s) : `sha256:${sha256(data)}`;
}

const join = (base: string, path: string): string => `${base.replace(/\/+$/, "")}${path}`;
const bodied = (method: string): boolean => method !== "GET" && method !== "HEAD";

/** A read is asked twice, the second time before the caller gets the first answer: nothing the caller does next can be what changed it. Anything else is asked once. */
async function pass(old: string, req: IncomingMessage, res: ServerResponse, out: string, signal: AbortSignal): Promise<boolean> {
  const method = req.method ?? "GET";
  const path = req.url ?? "/";
  if (!path.startsWith("/")) {
    res.writeHead(400).end();
    return false;
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const sent = Buffer.concat(chunks);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined && !HOP.has(k)) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  headers.set("accept-encoding", "identity");
  const got = await fetch(join(old, path), { method, headers, redirect: "manual", ...(bodied(method) && sent.length > 0 ? { body: sent } : {}) });
  const answer = Buffer.from(await got.arrayBuffer());
  let again: string | null = null;
  if (!bodied(method) && sent.length === 0) {
    try {
      const second = await fetch(join(old, path), { method, headers, redirect: "manual", signal });
      const text = asText(Buffer.from(await second.arrayBuffer()));
      if (second.status === got.status && text !== asText(answer)) again = text;
    } catch { /* asked once only: every field is compared */ }
  }
  const back: Record<string, string | string[]> = {};
  got.headers.forEach((v, k) => {
    if (!HOP.has(k) && k !== "content-encoding" && k !== "set-cookie") back[k] = v;
  });
  const cookies = got.headers.getSetCookie();
  if (cookies.length > 0) back["set-cookie"] = cookies;
  res.writeHead(got.status, back).end(answer);
  const body = asText(sent);
  // A request body that is not text cannot be sent again, so that exchange is passed through and not recorded.
  if (body.startsWith("sha256:")) return false;
  const type = headers.get("content-type");
  const one: EdgeCase = { method, path: mask(path), body, status: got.status, answer: asText(answer), ...(type ? { type } : {}), ...(again === null ? {} : { again }) };
  appendFileSync(out, `${JSON.stringify(one)}\n`, { mode: 0o600 });
  return true;
}

/** A proxy on 127.0.0.1 in front of the old service: each request passes through and is appended to `out`. Ends when the signal aborts; the count recorded. */
export async function recordEdge(o: { old: string; port: number; out: string; signal: AbortSignal }): Promise<number> {
  mkdirSync(dirname(o.out), { recursive: true, mode: 0o700 });
  let recorded = 0;
  const server = createServer((req, res) => {
    pass(o.old, req, res, o.out, o.signal).then(
      (kept) => {
        if (kept) recorded += 1;
      },
      () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      },
    );
  });
  await new Promise<void>((done, failed) => {
    server.once("error", failed);
    server.listen(o.port, "127.0.0.1", () => done());
  });
  await new Promise<void>((done) => {
    const stop = (): void => {
      server.close(() => done());
      server.closeAllConnections();
    };
    if (o.signal.aborted) stop();
    else o.signal.addEventListener("abort", stop, { once: true });
  });
  return recorded;
}

/** JSON.parse that does not round a large integer: two ids must not become one. A string is marked "s" and such a number "n", so neither is taken for the other. */
const parse = (s: string): unknown =>
  JSON.parse(s, ((_k: string, v: unknown, c?: { source?: string }) =>
    typeof v === "string" ? `s${v}` : typeof v === "number" && !Number.isSafeInteger(v) && /^-?\d+$/.test(c?.source ?? "") ? `n${c!.source}` : v) as Parameters<typeof JSON.parse>[1]);

/** The same value: JSON by its content (key order aside), everything else byte for byte. */
function content(s: string): string {
  try {
    return canonicalJson(parse(s));
  } catch {
    return s;
  }
}

const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const kind = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "list" : typeof v === "string" && v.startsWith("n") ? "number" : typeof v);

/** Whether the new answer is the old one, given two answers of the old service. Where those two agree, the new one must agree with them. Where they do not, the
 *  field is still there with the same kind of value, and its name goes to `varied`. */
function sameValue(a: unknown, b: unknown, next: unknown, at: string, varied: Set<string>): boolean {
  if (canonicalJson(a) === canonicalJson(b)) return canonicalJson(a) === canonicalJson(next);
  if (plain(a) && plain(b)) {
    if (!plain(next)) return false;
    return [...new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(next)])].every((k) => {
      const name = at === "" ? k : `${at}.${k}`, inA = Object.hasOwn(a, k), inB = Object.hasOwn(b, k);
      if (inA && inB) return Object.hasOwn(next, k) && sameValue(a[k], b[k], next[k], name, varied);
      if (!inA && !inB) return false;
      varied.add(name);
      return true;
    });
  }
  if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) return Array.isArray(next) && next.length === a.length && a.every((x, i) => sameValue(x, b[i], next[i], `${at}[]`, varied));
  if (at === "") return false; // nothing would be left to compare
  varied.add(at);
  return kind(next) === kind(a) || kind(next) === kind(b);
}

/** The fields left out when the new answer is the recorded one, or null when it is not. */
function sameAnswer(c: EdgeCase, answer: string): string[] | null {
  if (content(answer) === content(c.answer)) return [];
  if (c.again === undefined) return null;
  try {
    const varied = new Set<string>();
    return sameValue(parse(c.answer), parse(c.again), parse(answer), "", varied) ? [...varied] : null;
  } catch {
    return null; // not JSON: there is no field to leave out
  }
}

const clip = (s: string): string => {
  const one = s.replace(/[\x00-\x1f\x7f]+/g, " ");
  return one.length > 60 ? `${one.slice(0, 60)}...` : one;
};

/** Sends each recorded request to the new address and compares status and body. It really sends them: a POST is made again on the new service.
 *  `headers` are sent with each request (a sign-in, say) and are written nowhere. */
export async function replayEdge(o: { cases: string; next: string; headers?: Readonly<Record<string, string>> }): Promise<EdgeResult> {
  const lines = readFileSync(o.cases, "utf8").split("\n").filter(Boolean);
  const result: EdgeResult = { cases: lines.length, same: 0, differ: 0, first_diff: null, varied: [] };
  const varied = new Set<string>();
  for (const line of lines) {
    const c = JSON.parse(line) as EdgeCase;
    let why: string | null = null;
    try {
      const got = await fetch(join(o.next, c.path), { method: c.method, redirect: "manual", headers: { ...(c.type ? { "content-type": c.type } : {}), ...o.headers }, ...(bodied(c.method) && c.body ? { body: c.body } : {}) });
      const answer = asText(Buffer.from(await got.arrayBuffer()));
      if (got.status !== c.status) why = `status ${c.status} became ${got.status}`;
      else {
        const left = sameAnswer(c, answer);
        if (left === null) why = `body ${clip(c.answer)} became ${clip(answer)}${c.again === undefined ? "" : " (the old service also answers this one differently each time)"}`;
        else for (const f of left) varied.add(`${c.method} ${c.path} ${f}`.replace(/[\x00-\x1f\x7f]+/g, " "));
      }
    } catch {
      why = `status ${c.status} became no answer`;
    }
    if (why === null) result.same += 1;
    else {
      result.differ += 1;
      result.first_diff ??= `${c.method} ${clip(c.path)}: ${why}`;
    }
  }
  result.varied = [...varied];
  return result;
}
