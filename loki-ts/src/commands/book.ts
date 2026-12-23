// loki control book: the product book of one repository on the Hub. New file: no command owns the book.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { agentSeated } from "../util/agent_identity.ts";
import { hubOf, repoNameOf } from "./holes.ts";

export const BOOK_USAGE = `Usage: loki control book <command> [--repo owner/name]
  make                  Make the book from the wiki, the confirmed journeys and the knowledge facts, and keep it on the Hub
  show [--json]         The paragraphs with their sources, and the proposed edits
  edit <section> <file> Propose the text of the file as the new paragraph (a person only)
  start ID [--yes]      Show the expected cost of a proposed edit; with --yes, start it (a person only)
  drop ID               Drop a proposed edit; nothing is started
`;

interface Answer { say?: string; error?: string; brief?: string; sections?: { id: string; title: string; text: string; sources: { path: string; symbol: string }[]; made_at: string }[]; edits?: { id: string; section: string; state: string; text: string }[] }

export async function bookCmd(rest: readonly string[], env: NodeJS.ProcessEnv, o: { url: string }): Promise<number> {
  const out = (s: string): void => void process.stdout.write(s), err = (s: string): void => void process.stderr.write(s);
  const pos: string[] = [];
  let repo = "", yes = false, asJson = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--repo") repo = rest[++i] ?? "";
    else if (a.startsWith("--repo=")) repo = a.slice(7);
    else if (a === "--yes") yes = true;
    else if (a === "--json") asJson = true;
    else if (a === "--help" || a === "-h" || a === "help") { out(BOOK_USAGE); return 0; }
    else if (a.startsWith("-")) { err(`loki control book: unexpected ${a}\n${BOOK_USAGE}`); return 2; }
    else pos.push(a);
  }
  const [act, first, second] = pos;
  const wants: Record<string, number> = { make: 1, show: 1, edit: 3, start: 2, drop: 2 };
  if (!act) { out(BOOK_USAGE); return 0; }
  if (wants[act] !== pos.length) { err(BOOK_USAGE); return 2; }
  if (act !== "show" && agentSeated(env)) { err("loki control book: this is a person's act; an agent's session cannot do it\n"); return 1; }
  const hub = hubOf(o.url, env);
  const name = repo || repoNameOf(process.cwd(), env);
  const failed = (r: { status: number; body: Record<string, unknown> }): number => { err(`loki control book: ${r.status === 0 ? `nothing answered at ${o.url}` : String((r.body as Answer).error ?? `HTTP ${r.status}`)}\n`); return 1; };
  const said = (r: { status: number; body: Record<string, unknown> }): number => { if (r.status !== 200) return failed(r); out(`${(r.body as Answer).say ?? ""}\n`); return 0; };

  if (act === "make") return said(await hub.call("POST", "/v1/book/make", { repo: name }));
  if (act === "show") {
    const r = await hub.call("GET", `/v1/book?repo=${encodeURIComponent(name)}`);
    if (r.status !== 200) return failed(r);
    const b = r.body as Answer;
    if (asJson) { out(`${JSON.stringify(b)}\n`); return 0; }
    out(`${b.say ?? ""}\n`);
    for (const s of b.sections ?? []) out(`\n[${s.id}] ${s.title}\n${s.text}\nFrom ${s.sources.map((x) => `${x.path} (${x.symbol})`).join(", ")}, ${s.made_at.slice(0, 10)}\n`);
    for (const e of b.edits ?? []) out(`\nEdit ${e.id} of ${e.section}: ${e.state}\n${e.text}\n`);
    return 0;
  }
  if (act === "edit") {
    let text = "";
    try { text = readFileSync(second!, "utf8"); } catch { err(`loki control book edit: cannot read ${second}\n`); return 1; }
    return said(await hub.call("PUT", `/v1/book/sections/${encodeURIComponent(first!)}`, { repo: name, text }));
  }
  const path = `/v1/book/edits/${encodeURIComponent(first!)}/decide`;
  if (act === "drop" || yes) return said(await hub.call("POST", path, { act, ...(yes ? { yes: true } : {}) }));
  const r = await hub.call("POST", path, { act: "start" });
  if (r.status !== 200) return failed(r);
  const check = await hub.call("POST", "/v1/start/check", { target: (r.body as Answer).brief ?? "", repo: basename(name) });
  out(`${check.status === 200 ? String(check.body["output"] ?? "") : `The expected cost could not be read: ${String(check.body["error"] ?? `HTTP ${check.status}`)}`}\nNothing started. To start: loki control book start ${first} --yes\n`);
  return 0;
}
