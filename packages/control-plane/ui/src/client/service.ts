// The Hub's own health as GET /v1/service sends it (server/hub_health.ts). Pure.
export interface HubFact { id: string; state: "ok" | "look" | "failing" | "unknown"; say: string; value: number | null; do: string | null }

const LABEL: Readonly<Record<string, string>> = { store: "Database", disk: "Disk", queue: "Queue", workers: "Workers", background: "Background work", copy: "Database copy", version: "Installed version" };
const WORD: Readonly<Record<HubFact["state"], string>> = { ok: "Fine", look: "Look", failing: "Failing", unknown: "Not known" };

/** One [label, words] pair for each fact; none for a server that sends no health. */
export function healthRows(info: { health?: readonly HubFact[] | null }): [string, string][] {
  return (info.health ?? []).map((f) => [LABEL[f.id] ?? f.id, `${WORD[f.state] ?? "Not known"}. ${f.say}${f.do ? ` ${f.do}` : ""}`]);
}
