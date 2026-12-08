// loki improve mark, agreement and export: a person marks a blame or a reviewer finding right or wrong, Loki reports how often it was right,
// and an explicit, redacted, deduplicated training file. New file: no module owns marks or a training export. CORE ships the final exports;
// the DATA lane fills the bodies. The Mark line shape is in CORE's improve.ts. Local only: no network call, no session or provider import.
import type { BlameLayer, Confidence } from "./blame.ts";
import type { LaneMain } from "./improve.ts";

export interface Agreement { n: number; right: number; wrong: number; out_of_date: number; rate: number | null; enough: boolean }
export interface AgreementReport { schema: "loki.improve.agreement/1"; min: number; blame: { all: Agreement; by_layer: Partial<Record<BlameLayer, Agreement>>; by_confidence: Partial<Record<Confidence, Agreement>>; most_wrong: { cause: string; wrong: number; n: number }[] }; findings: Agreement }   // most_wrong: at most 5 causes, by wrong marks

const notBuilt = (what: string): LaneMain => async () => {
  process.stderr.write(`loki improve ${what}: this part is not in this build\n`);
  return 2;
};
/** `loki improve mark <run> <item> right|wrong [--note <text>]`. */
export const runMark: LaneMain = notBuilt("mark");
/** `loki improve agreement [--json]`. */
export const runAgreement: LaneMain = notBuilt("agreement");
/** `loki improve export allow|deny` and `loki improve export --training --out <file>`. */
export const runExport: LaneMain = notBuilt("export");
