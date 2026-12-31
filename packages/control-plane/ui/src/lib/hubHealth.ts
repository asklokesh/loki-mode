// The Hub's own health as GET /v1/service sends it (server/hub_health.ts). Pure.
export interface HubFact { id: string; state: "ok" | "look" | "failing" | "unknown"; say: string; value: number | null; do: string | null }

const LABEL: Readonly<Record<string, string>> = { store: "Database", disk: "Disk", queue: "Queue", workers: "Workers", background: "Background work", copy: "Database copy", version: "Installed version" };
const WORD: Readonly<Record<HubFact["state"], string>> = { ok: "Fine", look: "Look", failing: "Failing", unknown: "Not known" };

const RANK: Readonly<Record<string, number>> = { failing: 0, look: 1, unknown: 2, ok: 3 };

/** One [label, words] pair for each fact, problems first; none for a server that sends no health. */
export function healthRows(info: { health?: readonly HubFact[] | null }): [string, string][] {
  return [...(info.health ?? [])].sort((a, b) => (RANK[a.state] ?? 2) - (RANK[b.state] ?? 2)).map((f) => [LABEL[f.id] ?? f.id, `${WORD[f.state] ?? "Not known"}. ${f.say}${f.do ? ` ${f.do}` : ""}`]);
}

/** Queue workers that can take work now, and the live ones that cannot until somebody signs in. Pure. */
export function queueWorkers(rows: readonly { kind: string; state: string; waits?: string | null }[]): { live: number; signIn: number } {
  const q = rows.filter((r) => r.kind === "queue" && r.state === "live"), signIn = q.filter((r) => r.waits === "sign_in").length;
  return { live: q.length - signIn, signIn };
}
