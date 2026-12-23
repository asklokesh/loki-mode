// Two local senders that behave like a support desk and a usage source, bad rows and repeats included. New file: stand-ins stay apart from the contract.
// Stand-ins, not run. Their source names start with "stand-in", which is how the Hub marks what they send.
import type { SignalSender } from "./signal.ts";

const AT = "2026-01-01T00:00:00.000Z";

export const supportDeskStandIn: SignalSender = {
  name: "stand-in support desk",
  send: () => {
    const row = (id: string, customer: string, text: string) => ({ id, source: "stand-in-desk", customer, text, count: 1, at: AT });
    const first = row("desk-1", "acme", "Export to CSV fails for order 1041");
    return { contentType: "application/json", body: JSON.stringify([first, row("desk-2", "globex", "Export to CSV fails for order 2208"), first, { source: "stand-in-desk", text: "a row with no id" }, "not a row"]) };
  },
};

export const usageStandIn: SignalSender = {
  name: "stand-in usage source",
  send: () => ({
    contentType: "text/csv",
    body: ["id,source,customer,text,count,at", `use-1,stand-in-usage,initech,"Sign in page, left before finishing",12,${AT}`, `use-1,stand-in-usage,initech,"Sign in page, left before finishing",12,${AT}`, "use-2,stand-in-usage,,,3,not a time", ""].join("\n"),
  }),
};
