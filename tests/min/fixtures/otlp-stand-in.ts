import "./home-guard.ts";
// A stand-in for a trace collector (OTLP over HTTP, JSON or protobuf): a local listener on 127.0.0.1 that answers as it is told, so the sender is tried against
// a collector that is up, down, busy, refusing or slow. It reads every body and answers 400 to one it cannot read. It is a stand-in: passes against it say
// nothing about a real collector. Imported by safe-trace.ts and traces.sh.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type StandInMode = "200" | "500" | "503" | "400" | "401" | "415" | "415json" | "422" | "partial" | "page" | "slow";
export interface StandIn { url: string; got: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[]; mode: StandInMode; spanIds(): string[]; stop(): Promise<void> }

// The protobuf side, read by the field numbers of opentelemetry-proto, apart from the sender's writer. A field this does not know is an error.
type Read = (b: Buffer, wire: number) => unknown;
type Shape = Record<number, [name: string, wire: number, read: Read, repeated?: true]>;
const text: Read = (b) => b.toString("utf8"), hex: Read = (b) => b.toString("hex"), nano: Read = (b) => b.readBigUInt64LE(0).toString();
function varint(b: Buffer, at: number): [bigint, number] {
  let v = 0n;
  for (let shift = 0n; ; shift += 7n) {
    const x = b[at++];
    if (x === undefined) throw new Error("cut short");
    v |= BigInt(x & 127) << shift;
    if (x < 128) return [v, at];
  }
}
function message(shape: Shape): (b: Buffer) => Record<string, unknown> {
  return (b) => {
    const out: Record<string, unknown> = {};
    for (let at = 0; at < b.length; ) {
      const [tag, next] = varint(b, at), no = Number(tag >> 3n), wire = Number(tag & 7n), f = shape[no];
      at = next;
      if (!f || f[1] !== wire) throw new Error(`field ${no} wire ${wire}`);
      let part: Buffer;
      if (wire === 0) { const [, end] = varint(b, at); part = b.subarray(at, end); at = end; }
      else if (wire === 1) { part = b.subarray(at, at + 8); at += 8; }
      else { const [len, from] = varint(b, at); at = from + Number(len); part = b.subarray(from, at); }
      if (at > b.length) throw new Error("cut short");
      const v = f[2](part, wire);
      if (f[3]) ((out[f[0]] ??= []) as unknown[]).push(v); else out[f[0]] = v;
    }
    return out;
  };
}
const anyValue = message({ 1: ["stringValue", 2, text], 2: ["boolValue", 0, (b) => b[0] === 1], 3: ["intValue", 0, (b) => BigInt.asIntN(64, varint(b, 0)[0]).toString()], 4: ["doubleValue", 1, (b) => b.readDoubleLE(0)] });
const keyValue = message({ 1: ["key", 2, text], 2: ["value", 2, anyValue] });
const num: Read = (b) => Number(varint(b, 0)[0]);
const span = message({ 1: ["traceId", 2, hex], 2: ["spanId", 2, hex], 4: ["parentSpanId", 2, hex], 5: ["name", 2, text], 6: ["kind", 0, num], 7: ["startTimeUnixNano", 1, nano], 8: ["endTimeUnixNano", 1, nano], 9: ["attributes", 2, keyValue, true], 15: ["status", 2, message({ 3: ["code", 0, num] })] });
const scopeSpans = message({ 1: ["scope", 2, message({ 1: ["name", 2, text], 2: ["version", 2, text] })], 2: ["spans", 2, span, true] });
const request = message({ 1: ["resourceSpans", 2, message({ 1: ["resource", 2, message({ 1: ["attributes", 2, keyValue, true] })], 2: ["scopeSpans", 2, scopeSpans, true] }), true] });
/** ExportTraceServiceResponse { partial_success { rejected_spans: 2, error_message: "stand-in" } } */
const PARTIAL = Buffer.concat([Buffer.from([0x0a, 0x0c, 0x08, 0x02, 0x12, 0x08]), Buffer.from("stand-in")]);

/** mode "503" answers with Retry-After: 1; "partial" answers 200 and says it rejected 2 spans; "page" answers 200 with a web page; "slow" answers after 6 seconds;
 *  "415json" answers 415 to JSON and takes protobuf. got.body is the request as OTLP JSON text, whichever way it came. */
export async function startStandIn(mode: StandInMode = "200"): Promise<StandIn> {
  const got: StandIn["got"] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const srv: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c) => parts.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(parts), proto = req.headers["content-type"] === "application/x-protobuf";
      let body = raw.toString("utf8"), read = true;
      try { if (proto) body = JSON.stringify(request(raw)); if (!Array.isArray(JSON.parse(body).resourceSpans)) read = false; } catch { read = false; }
      got.push({ url: req.url ?? "", headers: req.headers, body });
      const answer = () => {
        try {
          const told = self.mode === "415json" ? (proto ? "200" : "415") : self.mode;
          res.statusCode = /^\d+$/.test(told) ? Number(told) : 200;
          if (res.statusCode === 200 && !read) res.statusCode = 400;
          if (told === "503") res.setHeader("retry-after", "1");
          if (told === "page") res.setHeader("content-type", "text/html; charset=utf-8");
          else if (proto) res.setHeader("content-type", "application/x-protobuf");
          if (told === "partial") res.end(proto ? PARTIAL : '{"partialSuccess":{"rejectedSpans":"2","errorMessage":"stand-in"}}');
          else res.end(proto ? Buffer.alloc(0) : "{}");
        } catch { /* the sender gave up */ }
      };
      if (self.mode === "slow") { const t = setTimeout(answer, 6000); timers.add(t); } else answer();
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const self: StandIn = {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, got, mode,
    spanIds: () => got.flatMap((g) => { try { return (JSON.parse(g.body).resourceSpans[0].scopeSpans[0].spans as { spanId: string }[]).map((s) => s.spanId); } catch { return []; } }),
    stop: () => new Promise<void>((r) => { for (const t of timers) clearTimeout(t); srv.closeAllConnections(); srv.close(() => r()); }),
  };
  return self;
}
