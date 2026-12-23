// loki control train: what waits behind what because two pieces plan to touch the same files. New file: the train command body.
// The Hub judges (routes/footprint.ts); this prints its sentences.
import { hubOf } from "./holes.ts";

export const TRAIN_USAGE = `Usage: loki control train <command>
  list [--repo R] [--json]   Queued work and what it waits behind, by the files it plans to touch
`;

interface Row { item: string; repo: string; title: string; behind: string | null; shared: string[] }

export async function trainCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const usage = (): number => { err(TRAIN_USAGE); return 2; };
  const [act, ...more] = rest;
  if (!act || act === "help" || rest.includes("--help") || rest.includes("-h")) { out(TRAIN_USAGE); return 0; }
  if (act !== "list") return usage();
  let repo = "", json = false;
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!, m = /^--repo(?:=(.*))?$/.exec(a);
    if (m) { repo = m[1] ?? more[++i] ?? ""; if (!repo) return usage(); }
    else if (a === "--json") json = true; else return usage();
  }
  const r = await hubOf(o.url, env).call("GET", `/v1/footprints${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`);
  if (r.status !== 200) {
    err(`loki control train list: ${r.status === 0 ? `nothing answered at ${o.url}` : typeof r.body["error"] === "string" ? r.body["error"] : `HTTP ${r.status}`}\n`);
    return 1;
  }
  if (json) { out(`${JSON.stringify(r.body)}\n`); return 0; }
  out(`${String(r.body["say"] ?? "")}\n`);
  for (const w of (Array.isArray(r.body["rows"]) ? r.body["rows"] : []) as Row[]) {
    out(`${w.item}  ${w.repo}  ${w.title}${w.behind ? `  waiting behind ${w.behind}, same files: ${w.shared.join(", ")}` : ""}\n`);
  }
  return 0;
}
