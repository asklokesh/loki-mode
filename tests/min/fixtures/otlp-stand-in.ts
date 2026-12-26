// A stand-in for a trace collector (OTLP over HTTP JSON): a local listener on 127.0.0.1 that answers as it is told, so the sender is tried against a
// collector that is up, down, busy, refusing or slow. It is a stand-in: passes against it say nothing about a real collector. Imported by safe-trace.ts.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export type StandInMode = "200" | "500" | "503" | "400" | "401" | "415" | "422" | "partial" | "page" | "slow";
export interface StandIn { url: string; got: { url: string; headers: Record<string, string | string[] | undefined>; body: string }[]; mode: StandInMode; spanIds(): string[]; stop(): Promise<void> }

/** mode "503" answers with Retry-After: 1; "partial" answers 200 and says it rejected 2 spans; "page" answers 200 with a web page; "slow" answers after 6 seconds. */
export async function startStandIn(mode: StandInMode = "200"): Promise<StandIn> {
  const got: StandIn["got"] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const srv: Server = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      got.push({ url: req.url ?? "", headers: req.headers, body: b });
      const answer = () => { try { res.statusCode = /^\d+$/.test(self.mode) ? Number(self.mode) : 200; if (self.mode === "503") res.setHeader("retry-after", "1"); if (self.mode === "page") res.setHeader("content-type", "text/html; charset=utf-8"); res.end(self.mode === "partial" ? '{"partialSuccess":{"rejectedSpans":"2","errorMessage":"stand-in"}}' : "{}"); } catch { /* the sender gave up */ } };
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
