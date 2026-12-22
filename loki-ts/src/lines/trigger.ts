// The "when" of a recurring job (a line in the code): one small contract, three triggers. Nothing else in TypeScript owns when work starts by itself.
import type { AdapterResult } from "../integrations/adapter.ts";
import type { LineSpec } from "./line_file.ts";
import { scheduleTrigger } from "./schedule.ts";
import { alertmanagerTrigger } from "./alertmanager.ts";
import { webhookTrigger } from "./webhook.ts";

export interface Firing {
  line: string;
  /** UTC ISO time this firing is due. */
  due_at: string;
  cause: "schedule" | "webhook" | "once";
  /** The same key twice is one firing. */
  key: string;
  /** Outside text, kept as data, never read as an instruction. */
  data: string | null;
  /** Set by an alert sender: which problem of the app this is, so the same problem twice is counted, not started twice. */
  problem?: { key: string; title: string; status: "firing" | "resolved"; alerts: number };
}

export interface Trigger {
  readonly kind: string;
  describe(): string;
  /** The first due time after `after` (UTC ISO), or null when there is none. */
  next?(after: string): string | null;
  /** Why the headers alone show that no sender of this job made the call, asked before a byte of the body is read; null when the sender is proven or only the
   *  body can prove it. A refused call is then answered without its body in memory. */
  headersRefuse?(headers: Headers): string | null;
  /** A signed call from outside; { ok: true, value: null } is a call that starts nothing. proven: the sender is known and it is the body that was refused. */
  accept?(request: Request): Promise<AdapterResult<Firing | null> & { proven?: true }>;
}

type Opts = { secret: (name: string) => string | null; line?: string };

export const TRIGGERS: Record<string, (when: LineSpec["when"], o: Opts) => Trigger> = {
  schedule: (when, _o) => (when.kind === "schedule" ? scheduleTrigger(when.cron, when.zone ?? "local") : failing("schedule")),
  webhook: (when, o) => (when.kind === "webhook" ? webhookTrigger(when.senders, o.secret, o.line ?? "") : failing("webhook")),
  alertmanager: (when, o) => (when.kind === "alertmanager" ? alertmanagerTrigger(when.senders, o.secret, o.line ?? "") : failing("alertmanager")),
};

function failing(kind: string): Trigger {
  return { kind, describe: () => `a ${kind} that does not match its file` };
}

/** The trigger a line's "when" names, or null for a kind this build does not know. */
export function trigger(when: LineSpec["when"], o: { secret?: (name: string) => string | null; line?: string } = {}): Trigger | null {
  const make = TRIGGERS[when.kind];
  return make ? make(when, { secret: o.secret ?? (() => null), ...(o.line !== undefined ? { line: o.line } : {}) }) : null;
}
