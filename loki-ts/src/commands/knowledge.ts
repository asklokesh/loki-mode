// `loki knowledge` across repositories: connect sources, sync them, ask. The one-repository commands (show, export, compact, on, off, standards) stay in
// commands/memory.ts, which sends every word below here.
import { discoverControlUrl } from "../../../packages/control-plane/src/shipper/discover.ts";
import { KnowledgeRefusal, type Who } from "../knowledge/access.ts";
import { addCodeFact, confirmFact, sourceWords } from "../knowledge/facts.ts";
import { FIND, openLayer, type Answer, type Find, type Knowledge, type SyncResult } from "../knowledge/knowledge.ts";
import { addAnyway, addListed, clean, diskSentence, headline, humanKb, listPlace, ManyBusy, ManyRefusal, placeKind, refuseSentence, relist, table, unfinished, type ManyRecord } from "../knowledge/connect_many.ts";
import { keepMeasured, LOCAL, type SourceRow } from "../knowledge/store.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { homeLokiDir } from "../util/paths.ts";
import { cleanQuoted as plain } from "../util/redact.ts";

export const LAYER_COMMANDS = ["add", "remove", "sync", "sources", "find", "fact", "confirm", "drift", "report", "check", "mcp", "share", "link", "index"] as const;
export const LAYER_USAGE = `Across repositories, trackers and documents:
       loki knowledge add <folder|github:owner/repo|jira:PROJECT|linear:TEAM|confluence:SPACE> [--scip <index.scip>] [--traces <file>] [--ttl <hours>]
                                connect a source and read it once (--scip: a symbol index your own build made; --traces: service calls as [{"parent","child"}])
       loki knowledge add <address> [--org <id>]   the same for a repository Loki clones and keeps for itself (https, ssh or git@), which push events
                                keep fresh (docs/ARCHITECTURE.md)
       loki knowledge add <a folder that holds checkouts|an owner's address|a file of addresses> [--list] [--add-anyway a,b] [--yes]
                                add every repository in one act: one table first (archived, forks and empty ones are skipped and counted; --add-anyway adds
                                the ones you name); --list shows the table and adds nothing; the same command goes on where it stopped after a kill, a
                                lost sign-in or a full disk; --yes goes on when the clones need more than the free space
       loki knowledge index [--watch]          read again every repository a push event named and nobody has read since, and those that moved with no
                                event (each is asked every 15 minutes at most); a running Hub does this by itself; --watch goes on until stopped
       loki knowledge sync [<name>] [--full]   read the sources again: who can read them, then what changed
       loki knowledge sources                  what is connected, how fresh it is, who owns it, which repository calls which
       loki knowledge find <${FIND.join("|")}> <words> [--source <name>] [--limit <n>] [--all] [--as <account>] [--run-as <account>]
       loki knowledge fact <text> --at <path>#<symbol> [--source <name>] [--check <command>]   write down a fact, or a rule with a command that shows it holds
                   [--owner <name>] [--review-by <YYYY-MM-DD>] [--expires <YYYY-MM-DD>]   who answers for it, and the last day a run is given it (refused until the store has these columns)
       loki knowledge confirm <id>             say that a stale fact is still true of the code as it is now
       loki knowledge drift                    documents that no longer match the code
       loki knowledge report [<name>]          what the last sync found different in who can read what
       loki knowledge remove <name>
       loki knowledge check                    stale facts and leaks on Loki's planted cases, counted
       loki knowledge share <name> --with org|team:<id>|user:<id>[,..]   who may read a checkout from other machines, through a Hub people sign in to
                                (--with nobody takes it back); trackers, code hosts and documents say themselves who may read what
       loki knowledge link <user> <account> --source <name>   which account of that system a signed-in person has, such as github:ann
                                --org <id> with any of these: the sources of another organisation of this Hub
       loki knowledge mcp [--run-as <account>]   serve the knowledge layer to an agent on this machine over MCP (stdio), through the running Hub
`;

const out = (s: string): void => void process.stdout.write(`${s}\n`);
const fail = (s: string, code = 1): number => {
  process.stderr.write(`Error: ${s}\n`);
  return code;
};

interface Parsed {
  words: string[];
  flags: Map<string, string[]>;
  bad: string | null;
}
const VALUED = new Set(["--scip", "--traces", "--ttl", "--source", "--limit", "--as", "--run-as", "--at", "--check", "--with", "--org", "--add-anyway", "--owner", "--review-by", "--expires"]);
const BARE = new Set(["--json", "--full", "--all", "--watch", "--list", "--yes"]);
function parse(argv: readonly string[]): Parsed {
  const p: Parsed = { words: [], flags: new Map(), bad: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) p.words.push(a);
    else if (BARE.has(a)) p.flags.set(a, []);
    else if (VALUED.has(a) && argv[i + 1] !== undefined) p.flags.set(a, [...(p.flags.get(a) ?? []), argv[++i]!]);
    else p.bad = p.bad ?? a;
  }
  return p;
}

function pick(k: Knowledge, name: string | undefined): SourceRow | null {
  const all = k.store.sources();
  return all.find((s) => s.name === name || s.id === name || s.location === name) ?? all.find((s) => s.name.endsWith(`/${name}`)) ?? null;
}

function syncLines(r: SyncResult): string[] {
  const facts = r.facts ? `, ${r.facts.confirmed.length} facts read again, ${r.facts.stale.length} stale, ${r.facts.retired.length} retired` : "";
  return [
    `${r.source.name}: ${r.ok ? `${r.items} item${r.items === 1 ? "" : "s"}${r.index ? `, indexed at ${r.index.commit.slice(0, 12)} in ${r.index.seconds} s` : ""}${facts}` : `not read: ${plain(r.note ?? "", 300)}`}`,
    ...(r.ok && r.note ? [`  ${plain(r.note, 300)}`] : []),
    ...(r.index?.engine ?? []).filter((e) => e.state !== "indexed").map((e) => `  ${e.part}: ${e.state === "missing" ? `not installed; to add it: ${e.note}` : `failed (${plain(e.note, 200)})`}`),
    ...(r.differences.length > 0 ? [`  ${r.differences.length} difference${r.differences.length === 1 ? "" : "s"} from the last read (loki knowledge report ${r.source.name})`] : []),
  ];
}

function answerLines(a: Answer, what: Find): string[] {
  const words = { symbol: "", import: " (in a file that imports the package)", text: what === "text" ? "" : " (text match)" };
  return [
    ...a.code.map((c) => `${c.source} ${c.path}:${c.line}${words[c.match]}${c.text ? `  ${plain(c.text, 160)}` : ""}`),
    ...a.facts.map((f) => `[${sourceWords({ kind: f.kind, url: f.url, path: null, symbol: null, at: f.date, commit_sha: f.commit, state: f.state }, f.source)}] ${plain(f.title, 160)}\n${f.text === f.title ? "" : `    ${plain(f.text, 400)}\n`}    id ${f.id}${f.why_stale ? `; ${plain(f.why_stale, 200)}` : ""}${f.terms_words ? `; ${f.terms_words}` : ""}`),
    ...(a.code.length + a.facts.length === 0 ? ["Nothing found in what you can read."] : []),
    ...a.notes.map((n) => `Note: ${n}`),
  ];
}

async function check(json: boolean): Promise<number> {
  const { plantedCounts } = await import("../knowledge/planted.ts");
  const { ran, ...counts } = await plantedCounts();
  keepMeasured({ at: new Date().toISOString(), stale: counts.stale, leaks: counts.leaks });
  if (json) out(JSON.stringify({ ...counts, cases: ran }, null, 2));
  else {
    out(`Stale facts served as true: ${counts.stale.served} of ${counts.stale.cases} planted cases`);
    out(`Items served to someone who may not read them: ${counts.leaks.served} of ${counts.leaks.cases} planted cases`);
    for (const f of counts.failed) out(`  failed: ${f}`);
  }
  return counts.failed.length === 0 ? 0 : 1;
}

/** An MCP server on standard input and output for an agent on this machine: each message goes to the Hub's own MCP service with the Hub's token, which
 *  this process reads and the agent never sees. */
async function serveMcp(env: NodeJS.ProcessEnv, runAs: string | undefined): Promise<number> {
  const url = await discoverControlUrl(env);
  if (!url) return fail("no Loki Hub is running on this machine; start it with: loki dashboard");
  const headers = { ...hubHeaders(env, url), "content-type": "application/json", accept: "application/json, text/event-stream", ...(runAs ? { "x-loki-knowledge-run": runAs } : {}) };
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin) {
    rest += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines.filter((l) => l.trim() !== "")) {
      const r = await fetch(`${url}/v1/knowledge/mcp`, { method: "POST", headers, body: line }).catch(() => null);
      const body = r ? (await r.text()).trim() : "";
      if (r?.ok) {
        if (body !== "") out(body.replace(/\n/g, " "));
        continue;
      }
      let id: unknown = null;
      try {
        id = (JSON.parse(line) as { id?: unknown }).id ?? null;
      } catch { /* not JSON: answered without an id */ }
      if (id !== null) out(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: r ? `the Loki Hub answered HTTP ${r.status}` : "the Loki Hub did not answer" } }));
    }
  }
  return 0;
}

/** What a source lacks, in one line. Text search is built in: a source read by an older Loki has none until its first question or its next sync. */
export const partLine = (e: { part: string; state: string; note: string }, source: string): string =>
  `${e.part}: ${e.state !== "missing" ? `failed (${plain(e.note, 200)})` : e.part === "Text search" ? `built in now; the first text search reads this repository, or run loki knowledge sync ${source}` : `not installed; to add it: ${e.note}`}`;
export async function runLayer(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const sub = argv[0] as (typeof LAYER_COMMANDS)[number];
  const p = parse(argv.slice(1));
  const json = p.flags.has("--json");
  const flag = (name: string): string | undefined => p.flags.get(name)?.at(-1);
  if (p.bad) return fail(`unknown or incomplete flag '${p.bad}' for 'knowledge ${sub}'\n${LAYER_USAGE}`, 2);
  if (sub === "check") return check(json);
  if (sub === "mcp") return serveMcp(env, flag("--run-as"));
  const org = flag("--org");
  let opened: Awaited<ReturnType<typeof openLayer>>;
  try {
    opened = await openLayer(env, { create: sub === "add", ...(org ? { org } : {}) });
  } catch (e) {
    return fail((e as Error).message);
  }
  if (!opened) {
    if (json) out(JSON.stringify({ sources: [], edges: [], unresolved: [] }));
    else out(`Nothing is connected in ${homeLokiDir()}/knowledge. Start with: loki knowledge add <a folder that holds your checkouts, or your owner's address>`);
    return sub === "sources" ? 0 : 1;
  }
  const { k, close } = opened;
  try {
    return await run(sub, k, p, flag, json, env);
  } catch (e) {
    if (e instanceof KnowledgeRefusal) {
      if (json) out(JSON.stringify({ refused: e.code, message: e.message }));
      return fail(e.message, 4);
    }
    return fail((e as Error).message);
  } finally {
    close();
  }
}

const WATCH_MS = 5000;
/** One line for each repository that was read. Exit 1 when one could not be. */
async function serveIndex(k: Knowledge, watch: boolean, json: boolean): Promise<number> {
  let failed = 0;
  const say = (r: Parameters<NonNullable<Parameters<Knowledge["readPushes"]>[0]>>[0]): void => {
    if (r.note !== null) failed++;
    const what = { source: r.source?.name ?? r.row.source_id, commit: r.row.commit_sha, waited_s: Math.round((Date.now() - Date.parse(r.row.received_at)) / 100) / 10, files_changed: r.index?.changed ?? null, rows_written: r.index?.rows ?? null, note: r.note };
    if (json) out(JSON.stringify(what));
    else out(r.note === null ? `${what.source}: read at ${what.commit.slice(0, 12)}, ${what.waited_s} s after the push${what.files_changed === null ? "" : `; ${what.files_changed} files changed, ${what.rows_written} rows written`}` : `${what.source}: not read: ${plain(r.note, 300)}`);
  };
  do {
    await k.readPushes(say);
    if (watch) await new Promise((r) => setTimeout(r, WATCH_MS));
  } while (watch);
  return failed === 0 ? 0 : 1;
}

/** `add` for a place that holds several repositories: list once, show one table, add every row, and say what is left. The same command finishes an add that stopped. */
async function addMany(k: Knowledge, place: string, p: Parsed, env: NodeJS.ProcessEnv, json: boolean): Promise<number> {
  for (const f of ["--scip", "--traces", "--ttl"]) if (p.flags.has(f)) return fail(`${f} is for one repository; ${place} holds several`, 2);
  const anyway = (p.flags.get("--add-anyway") ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const listOnly = p.flags.has("--list");
  let rec: ManyRecord;
  try {
    const before = listOnly ? null : unfinished(k, place);
    rec = before ? addAnyway(k, before, anyway) : await listPlace(k, place, { addAnyway: anyway, deps: { env, by: "cli" }, dry: listOnly });
    if (before && !json) out(`Going on with the unfinished list of ${rec.place}: ${headline(rec)}`);
    if (listOnly || rec.rows.every((r) => r.state !== "to_add" && r.state !== "waiting" && r.state !== "failed")) {
      if (json) out(JSON.stringify(rec, null, 2));
      else { out(headline(rec)); table(rec).forEach(out); if (rec.said) out(rec.said); if (rec.need_kb !== null && rec.need_kb > 0) out(`About ${humanKb(rec.need_kb)} to clone, ${humanKb(rec.free_kb)} free.`); }
      return listOnly || clean(rec) ? 0 : 1;
    }
    const tight = diskSentence(rec);
    if (tight && !p.flags.has("--yes")) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) { out(`${tight} Nothing was cloned. Run the same command with --yes to go on.`); return 1; }
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const yes = /^y(es)?$/i.test((await rl.question(`${tight} Go on? [y/N] `)).trim());
      rl.close();
      if (!yes) { out("Nothing was cloned. The list is kept; run the same command to go on."); return 1; }
    }
    if (!json) { const todo = rec.rows.filter((r) => r.state === "to_add" || r.state === "waiting" || r.state === "failed").length; out(`${rec.listed} listed at ${rec.place}. Adding ${todo}.`); }
    let n = 0;
    const todo = rec.rows.filter((r) => r.state === "to_add" || r.state === "waiting" || r.state === "failed").length;
    rec = await addListed(k, rec.id, (r) => { n++; if (!json) out(`  ${String(n).padStart(String(todo).length)}/${todo} ${r.name}: ${r.state.replace("_", " ")}${r.why && r.state !== "skipped" ? ` (${r.why})` : ""}`); }, { env, by: "cli" });
  } catch (e) {
    if (e instanceof ManyRefusal || e instanceof ManyBusy) return fail(e.message);
    throw e;
  }
  if (json) out(JSON.stringify(rec, null, 2));
  else {
    out(headline(rec));
    table(rec, false).forEach(out);
    if (rec.rows.some((r) => r.state === "failed" || r.state === "waiting")) out(`Run the same command to go on: loki knowledge add ${rec.place}`);
  }
  return clean(rec) ? 0 : 1;
}

async function run(sub: (typeof LAYER_COMMANDS)[number], k: Knowledge, p: Parsed, flag: (n: string) => string | undefined, json: boolean, env: NodeJS.ProcessEnv): Promise<number> {
  const word = p.words[0];
  const who: Who = { asker: flag("--as") ?? LOCAL, run: flag("--run-as") ?? null };
  if (sub === "add") {
    if (!word) return fail(`say what to connect\n${LAYER_USAGE}`, 2);
    const kind = placeKind(word);
    if (kind === "none") return fail(refuseSentence(word), 2);
    if (kind !== "one") return addMany(k, word, p, env, json);
    const hours = flag("--ttl");
    if (hours !== undefined && !(Number(hours) > 0)) return fail("--ttl takes a number of hours above 0", 2);
    const traces = flag("--traces");
    const source = k.connect(word, { scip: p.flags.get("--scip") ?? [], ...(hours ? { ttl_s: Math.round(Number(hours) * 3600) } : {}), ...(traces ? { traces } : {}) });
    const r = await k.sync(source);
    if (json) out(JSON.stringify(r));
    else {
      syncLines(r).forEach(out);
      // a folder name may hold a space or another character a shell reads
      if (r.ok) out(`Next: loki knowledge find text <words> --source ${/^[\w./@-]+$/.test(source.name) ? source.name : `'${source.name.replaceAll("'", `'\\''`)}'`}`);
    }
    return r.ok ? 0 : 1;
  }
  if (sub === "sync") {
    const chosen = word ? pick(k, word) : null;
    if (word && !chosen) return fail(`no source named ${word}; see: loki knowledge sources`);
    const results: SyncResult[] = [];
    for (const s of chosen ? [chosen] : k.store.sources()) {
      // one host that refuses the sign-in does not leave the other sources unread
      try { results.push(await k.sync(s, { full: p.flags.has("--full") })); }
      catch (e) { results.push({ source: k.store.source(s.id) ?? s, ok: false, note: (e as Error).message, items: k.store.items(s.id).length, differences: [] }); }
    }
    if (json) out(JSON.stringify(results));
    else results.flatMap(syncLines).forEach(out);
    if (!word && !json) {
      for (const f of await relist(k, { env })) {
        const adds = f.new_rows.filter((r) => r.state === "to_add").length;
        out(`${f.new_rows.length} new repositor${f.new_rows.length === 1 ? "y" : "ies"} at ${f.place}${adds < f.new_rows.length ? ` (${adds} to add, the rest skipped)` : ""}. Add ${adds === 1 ? "it" : "them"} with: loki knowledge add ${f.place}`);
      }
    }
    return results.every((r) => r.ok) ? 0 : 1;
  }
  if (sub === "index") return serveIndex(k, p.flags.has("--watch"), json);
  if (sub === "share") {
    const s = pick(k, word);
    const readers = (flag("--with") ?? "").split(",").map((r) => r.trim()).filter(Boolean);
    if (!s || readers.length === 0) return fail(`say which source, and --with org, team:<id>, user:<id> or nobody\n${LAYER_USAGE}`, 2);
    k.share(s, readers.includes("nobody") ? [] : readers);
    out(readers.includes("nobody") ? `${s.name} is read on this machine only.` : `${s.name} can be read by ${readers.join(", ")} through a Hub they sign in to, and on this machine.`);
    return 0;
  }
  if (sub === "link") {
    const s = pick(k, flag("--source"));
    if (!s || !word || p.words.length < 2) return fail(`say who, which account, and --source\n${LAYER_USAGE}`, 2);
    k.link(s, word, p.words.slice(1));
    out(`${word} is ${p.words.slice(1).join(", ")} in ${s.name}.`);
    return 0;
  }
  if (sub === "remove") {
    const s = pick(k, word);
    if (!s) return fail(`no source named ${word ?? "(none given)"}; see: loki knowledge sources`);
    k.remove(s);
    out(`Removed ${s.name}: its items, its index and its record of who can read it. Nothing outside Loki was changed.${s.kind === "code" ? " It stays disconnected until you add it again with loki knowledge add, and the Hub drops it from its repository list unless runs name it." : ""}${s.kind === "code" && !s.config.kept ? ` The folder ${s.location} was not touched.` : ""}`);
    return 0;
  }
  if (sub === "find") {
    const query = p.words.slice(1).join(" ");
    if (!(FIND as readonly string[]).includes(word ?? "") || query === "") return fail(`say what to find: ${FIND.join(", ")}, then the words\n${LAYER_USAGE}`, 2);
    const limit = flag("--limit");
    const source = flag("--source");
    const a = k.find(word as Find, query, who, { ...(source ? { source: pick(k, source)?.id ?? source } : {}), ...(limit ? { limit: Number(limit) || 30 } : {}), all: p.flags.has("--all") });
    if (json) out(JSON.stringify(a, null, 2));
    else answerLines(a, word as Find).forEach(out);
    return 0;
  }
  if (sub === "fact") {
    const at = /^([^#]+)#(.+)$/.exec(flag("--at") ?? "");
    if (!word || !at) return fail(`a fact needs its text and --at <path>#<symbol>\n${LAYER_USAGE}`, 2);
    const s = pick(k, flag("--source") ?? process.cwd());
    if (!s || s.kind !== "code") return fail("name a connected repository with --source, or run this in one");
    const rule = flag("--check");
    const id = addCodeFact(k.store, s, { text: p.words.join(" "), path: at[1]!, symbol: at[2]!, ...(rule ? { check: rule } : {}), owner: flag("--owner") || null, review_by: flag("--review-by") || null, expires: flag("--expires") || null });
    k.store.audit(LOCAL, "knowledge.fact", id, "ok", p.words.join(" "));
    out(`Written down as ${id}, tied to ${at[2]} in ${at[1]}. It goes stale when that file changes.`);
    return 0;
  }
  if (sub === "confirm") {
    const item = word ? k.store.item(word) : null;
    const s = item ? k.store.source(item.source_id) : null;
    if (!item || s?.kind !== "code") return fail(`no fact ${word ?? "(none given)"} about code; find its id with: loki knowledge find facts <words> --all`);
    const why = confirmFact(k.store, s, item);
    if (why) return fail(why);
    k.store.audit(LOCAL, "knowledge.confirm", item.id, "ok", item.title);
    out(`${item.id} is current again, as of this commit.`);
    return 0;
  }
  if (sub === "drift") {
    const rows = k.drift(who);
    if (json) out(JSON.stringify(rows, null, 2));
    else if (rows.length === 0) out("No document names code that is gone or newer than the document.");
    else rows.forEach((d) => out(`${plain(d.title, 160)} (${d.at.slice(0, 10)})${d.url ? ` ${d.url}` : ""}\n${d.reasons.map((r) => `  ${plain(r, 240)}`).join("\n")}`));
    return 0;
  }
  if (sub === "report") {
    const rows = k.syncReport(who, word ? pick(k, word)?.id ?? word : undefined);
    if (json) out(JSON.stringify(rows, null, 2));
    else for (const r of rows) {
      out(`${r.source}: rights read ${r.taken_at.slice(0, 16)}, good for ${Math.round(r.ttl_s / 3600)} h; ${r.differences.length} difference${r.differences.length === 1 ? "" : "s"}`);
      for (const d of r.differences) out(`  ${d.id}: ${d.change}${d.gained?.length ? `; can read it now: ${d.gained.join(", ")}` : ""}${d.lost?.length ? `; can no longer: ${d.lost.join(", ")}` : ""}`);
    }
    return 0;
  }
  const m = k.map(who);
  if (json) {
    out(JSON.stringify(m, null, 2));
    return 0;
  }
  for (const s of m.sources) {
    const items = `${s.items.current} current${s.items.stale ? `, ${s.items.stale} stale` : ""}${s.items.retired ? `, ${s.items.retired} retired` : ""}`;
    out(`${s.name} (${s.kind.replace("_", " ")}): ${items}; ${s.synced_at ? `read ${s.synced_at.slice(0, 16)}` : "never read"}${s.commit ? ` at ${s.commit.slice(0, 12)}` : ""}${s.waiting_for ? `; pushed to ${s.waiting_for.slice(0, 12)} and not read since` : s.behind ? "; the checkout has moved since: the Hub reads it again once its edits are committed, or run loki knowledge sync" : ""}`);
    if (s.owners.length > 0) out(`  owned by ${s.owners.map((o) => o.owner).join(", ")} [${s.owners[0]!.source}]`);
    for (const e of s.engine.filter((x) => x.state !== "indexed")) out(`  ${partLine(e, s.name)}`);
    if (s.note) out(`  ${plain(s.note, 300)}`);
  }
  out(m.query_time ? `query time, last day: ${m.query_time.n} reads, median ${m.query_time.p50_ms} ms, 95th percentile ${m.query_time.p95_ms} ms` : "query time: not measured");
  for (const e of m.edges) out(`${e.from} uses ${e.name} of ${e.to} [${e.path}:${e.line}, ${e.kind}]`);
  for (const e of m.events ?? []) out("Event report from " + e.producer + " (" + e.producer_commit.slice(0, 12) + ") to " + e.consumer + " (" + e.consumer_commit.slice(0, 12) + ") for " + e.project + "/" + e.topic + " at " + e.observed_at + " [" + plain(e.path, 200) + ", row " + e.row + "]. Review only.");
  for (const e of m.unresolved ?? []) out(`Needs review for ${[...new Set([e.from, e.to].filter(Boolean))].join(" and ")}: ${plain(e.name, 200)} [${plain(e.path, 200)}${e.line ? `:${e.line}` : ""}]`);
  return 0;
}
