// Classes of edge case in goal review: each has a rule, or a person's "not applicable" with a reason, or it is open. The planner never writes a
// ruling: they are read only from what a person wrote (plan/ledger.ts applyAnswers, and the plan review at the terminal).
import type { EdgeClass, EdgeRuling, ProgramRecord } from "./record.ts";

export const EDGE_CLASSES: readonly { class: EdgeClass; means: string }[] = [
  { class: "duplicate_event", means: "the same event or request arrives twice" },
  { class: "partial_effect", means: "only some of the intended changes happen" },
  { class: "split_effect", means: "the changes land in different places or at different times" },
  { class: "missing_confirmation", means: "an action is sent and no answer comes back" },
  { class: "late_case", means: "a case arrives after its deadline or after the work closed" },
];

export type EdgeRow = { class: EdgeClass; means: string } &
  ({ state: "rule"; rule: string } | { state: "not_applicable"; by: string; reason: string } | { state: "open" });

const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const rulings = (rec: ProgramRecord): EdgeRuling[] => (Array.isArray(rec.edge_rulings) ? rec.edge_rulings : []);

/** Every class, always. A record without rulings, or with a ruling that lacks its words, shows the class as open. */
export function edgeTable(rec: ProgramRecord): EdgeRow[] {
  return EDGE_CLASSES.map((c): EdgeRow => {
    const r = rulings(rec).findLast((x) => x?.class === c.class);
    if (text(r?.rule)) return { ...c, state: "rule", rule: r.rule };
    const na = r?.not_applicable;
    if (text(na?.by) && text(na?.reason)) return { ...c, state: "not_applicable", by: na.by, reason: na.reason };
    return { ...c, state: "open" };
  });
}

/** The table as goal review shows it. */
export function edgeText(rec: ProgramRecord): string[] {
  const rows = edgeTable(rec), open = rows.filter((r) => r.state === "open").length;
  return [
    "## Edge cases",
    ...rows.map((r) => `- ${r.class} (${r.means}): ${r.state === "rule" ? `rule: ${r.rule}` : r.state === "not_applicable" ? `not applicable, says ${r.by}: ${r.reason}` : "open"}`),
    ...(open ? [`${open} open. To settle one, answer with "rule <class>: <what must happen>" or "not applicable <class>: <why>".`] : []),
  ];
}

const NAMES = EDGE_CLASSES.map((c) => c.class.replace("_", "[ _-]")).join("|");
const LINE = new RegExp(`^(rule|not[ -]applicable)\\s+(${NAMES})\\s*:\\s*(\\S.*)$`, "i");

/** Whether any line of what a person wrote answers an edge case. Records nothing. */
export const edgeAnswer = (written: string): boolean => written.split("\n").some((raw) => LINE.test(raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim()));

/** Takes the edge case lines out of what a person wrote and records them; other lines are left alone. `rules`: a rule was set or changed, so the
 *  plan has to be made again. `changed`: any row changed, so the shown plan has to be written again. "Not applicable" is not taken from the steer
 *  file, which is a file in the repository that other processes can write. */
export function applyEdgeAnswers(rec: ProgramRecord, written: string, by: string): { said: string[]; matched: boolean; changed: boolean; rules: boolean } {
  const out = { said: [] as string[], matched: false, changed: false, rules: false };
  for (const raw of written.split("\n")) {
    const m = LINE.exec(raw.replace(/[\x00-\x1f\x7f]+/g, " ").trim());
    if (!m) continue;
    out.matched = true;
    const cls = m[2]!.toLowerCase().replace(/[ -]/, "_") as EdgeClass, words = m[3]!.trim(), isRule = m[1]!.toLowerCase() === "rule";
    if (!isRule && (!text(by) || by === ".loki/HUMAN_INPUT.md")) {
      out.said.push(`${cls} stays as it was: write "not applicable" with loki answer, in the Hub or at the terminal`);
      continue;
    }
    const was = edgeTable(rec).find((r) => r.class === cls)!;
    if (isRule ? was.state === "rule" && was.rule === words : was.state === "not_applicable" && was.reason === words) continue;
    rec.edge_rulings = [...rulings(rec).filter((r) => r?.class !== cls), isRule ? { class: cls, rule: words } : { class: cls, not_applicable: { by, reason: words } }];
    out.changed = true;
    out.rules ||= isRule;
    out.said.push(isRule ? `${cls} has a rule: ${words}` : `${cls} is not applicable: ${words}`);
  }
  return out;
}
