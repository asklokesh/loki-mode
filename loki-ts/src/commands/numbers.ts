// loki control numbers: the number a person names for a shipped change, read before and after. Every command asks the Hub. New file: the
// numbers command body.
import { hubHeaders } from "../util/credential_env.ts";

export const NUMBERS_USAGE = `Usage: loki control numbers <command>
  source add <name> <address> [--key-ref NAME]   Add a metrics source (an admin). --key-ref names the secret on the Hub, never the value
  watch <repo> <query> [--work ID] [--window MIN] [--source NAME] [--live-at TIME]
                                                 Watch one number. $window in the query is the window (60 minutes unless --window)
  read <id> [--live-at TIME]                     Read the window before the change went live and the same window now
  list                                           The sources and what each watched number did
`;

type Answer = { sources: { name: string; address: string; last_test: string | null }[]; watched: { id: string; repo: string | null; line: string }[]; say: string; mark: string };

export async function numbersCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(`${s}\n`), err = (s: string): void => void process.stderr.write(`${s}\n`);
  const flags: Record<string, string> = {}, pos: string[] = [];
  let bad: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!, m = /^--(key-ref|work|window|source|live-at)(?:=(.*))?$/s.exec(a);
    if (m) { const v = m[2] ?? rest[++i]; if (v === undefined) bad = a; else flags[m[1]!] = v; }
    else if (a === "--help" || a === "-h" || a === "help") { out(NUMBERS_USAGE); return 0; }
    else if (a.startsWith("--")) bad = a;
    else pos.push(a);
  }
  const [act, one, two, three] = pos;
  if (!act) { out(NUMBERS_USAGE); return 0; }
  const want: Record<string, number> = { source: 4, watch: 3, read: 2, list: 1 };
  if (bad || want[act] !== pos.length || (act === "source" && one !== "add")) { err(`${bad ? `loki control numbers: unexpected ${bad}\n` : ""}${NUMBERS_USAGE}`); return 2; }

  const headers = { ...hubHeaders(env, o.url), "content-type": "application/json" };
  const ask = async (method: string, path: string, body?: unknown): Promise<Answer | null> => {
    try {
      const res = await fetch(`${o.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) return b as unknown as Answer;
      err(`loki control numbers: ${String(b["say"] ?? b["error"] ?? `the Hub answered ${res.status}`)}`);
    } catch { err(`loki control numbers: no Hub answered at ${o.url}`); }
    return null;
  };
  const said = (b: Answer | null): number => { if (!b) return 1; out(b.say); return 0; };

  if (act === "source") return said(await ask("PUT", "/v1/numbers/sources", { name: two, address: three, key_ref: flags["key-ref"] ?? null }));
  if (act === "read") return said(await ask("POST", `/v1/numbers/${encodeURIComponent(one!)}/read`, flags["live-at"] ? { live_at: flags["live-at"] } : {}));
  const have = await ask("GET", "/v1/numbers");
  if (!have) return 1;
  if (act === "list") {
    for (const s of have.sources) out(`${s.name}  ${s.address}${s.last_test ? `  (${s.last_test})` : ""}`);
    for (const w of have.watched) out(`${w.id}  ${w.repo ?? ""}  ${w.line}`);
    out(`${have.say} [${have.mark}]`);
    return 0;
  }
  const source = flags["source"] ?? (have.sources.length === 1 ? have.sources[0]!.name : null);
  if (!source) { err(`loki control numbers watch: ${have.sources.length ? "name one source with --source" : "add a source first"}`); return 2; }
  return said(await ask("PUT", "/v1/numbers", { source, repo: one, query: two, window_min: Number(flags["window"] ?? 60), work: flags["work"], live_at: flags["live-at"] }));
}
