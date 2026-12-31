// `loki wide`: one change, every repository. Say a change once; Loki finds the repositories it applies to, shows why for each, tries it on a few, lets a
// person approve the way once, then carries it through the rest. With a Hub running the Hub's own routes are used and nothing else drives; with none, this
// command drives the same record itself (wide/machine.ts), starting `loki start` in each folder.
import { usdText } from "../measures/compute.ts";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { discoverControlUrl } from "../../../packages/control-plane/src/shipper/discover.ts";
import { openLayer } from "../knowledge/knowledge.ts";
import { hubHeaders } from "../util/credential_env.ts";
import { agentSeated } from "../util/agent_identity.ts";
import { localDeps, markReady, runDiff } from "../wide/local_deps.ts";
import { act, look as lookMachine, mayTell, open as openWide, step, undo as undoMachine } from "../wide/machine.ts";
import { byOwner, changeTry, forecastText, headline, isGood, reasonGroups, summary } from "../wide/counts.ts";
import { allRefs, listRecords, load, locked, readEvents, type WideRef } from "../wide/record.ts";
import type { ActAnswer, AfterEnd, Sign, UndoLine, WideAct, WideDeps, WideEvent, WideItem, WideLeft, WidePlan, WideRecord, WideStage, WideSummary, Who } from "../wide/types.ts";

const TEXT_MAX = 100_000; // the Hub's TASK_MAX: the whole brief of a run is the change's text and more
const WIDE_COMMANDS = ["list", "show", "scope", "go", "way", "again", "stop", "undo", "run", "events", "look", "ready", "diff"] as const;
const WIDE_USAGE = `One change, every repository:
       loki wide "<what to change>" [--only a,b] [--sign <words>] [--pilot-count N] [--wave-size N|auto] [--at-once N] [--ask-each-wave] [--no-draft]
                [--example commit:<repo>@<sha> | issue:<repo>#<n> | file:<repo>:<path>] [--stop-at <usd>] [--per-owner N]
                                find every connected repository the change applies to, show why for each, and wait for you
       loki wide list [--all]                  the changes in progress (--all: finished and stopped ones too)
       loki wide show [<id>] [--place in|out|unsure|unread] [--repo <name>] [--hits N] [--all]   what was found and where each repository is now
       loki wide scope <id> [--in <repo>] [--out <repo>] --why "<reason>" [--pilot a,b] [--pilot-count N] [--wave-size N|auto] [--at-once N] [--go]
                                move repositories in or out, choose the first few, or let it go (--go)
       loki wide go <id>                       let the scope go (it starts the first few), or after a hold decide what happens to each that did not make it:
                [--again <repo>]... [--leave-out <repo>]... [--stand <repo>]... [--rest again|leave-out|stand] [--note "<text>"]
                [--others [--use-version "<version>"]]   let the repositories that depend on a library go before its pull request is merged
                                on a stopped change: let it go on where it was
       loki wide way <id> [--edit <file> | --approve]   read the way the first few taught, change it, or approve it for all the rest
       loki wide again <id> <repo> [--note "<text>"]   send one repository again, with a note for the new try
       loki wide stop <id> [--reason "<text>"]         stop the runs that are going; nothing is taken back
       loki wide undo <id> [--apply] [--repo a,b]      what taking the change back would do in each repository; --apply does it (needs LOKI_UNDO=1)
       loki wide run <id>                      go on carrying a change after this command was stopped
       loki wide events <id> [--after N]       everything that was decided and when
       loki wide look [<id>]                   search every repository again for what is left of the old way
       loki wide ready <id> [--repo a,b]       mark the verified draft pull requests ready for review
       loki wide diff <id> --repo <name>       the real change one of the first few made, to read before the way is approved
  Add --json to a reading command for one JSON object. Add --no-wait to an act to return as soon as it has started what it can.
`;

const out = (s: string): void => void process.stdout.write(`${s}\n`);
const fail = (s: string, code = 1): number => { process.stderr.write(`Error: ${s}\n`); return code; };
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const flat = (s: string, max = 160): string => { const t = s.replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1)}...` : t; };

// ---- arguments ----
const VALUED = new Set(["--only", "--sign", "--pilot", "--pilot-count", "--wave-size", "--at-once", "--in", "--out", "--why", "--again", "--leave-out", "--stand", "--rest", "--note", "--reason", "--edit", "--repo", "--place", "--state", "--wave", "--owner", "--hits", "--after", "--example", "--use-version", "--stop-at", "--per-owner"]);
const BARE = new Set(["--json", "--all", "--go", "--approve", "--apply", "--ask-each-wave", "--no-ask-each-wave", "--no-draft", "--draft", "--others", "--no-wait", "--help", "-h"]);
interface Args { words: string[]; order: [string, string][]; flags: Map<string, string[]>; bad: string | null }
function parse(argv: readonly string[]): Args {
  const p: Args = { words: [], order: [], flags: new Map(), bad: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--") && a !== "-h") p.words.push(a);
    else if (BARE.has(a)) p.flags.set(a, []);
    else if (VALUED.has(a) && argv[i + 1] !== undefined) { const v = argv[++i]!; p.order.push([a, v]); p.flags.set(a, [...(p.flags.get(a) ?? []), v]); }
    else p.bad = p.bad ?? a;
  }
  return p;
}
const one = (p: Args, n: string): string | undefined => p.flags.get(n)?.at(-1);
const many = (p: Args, n: string): string[] => p.flags.get(n) ?? [];
const names = (v: string): string[] => v.split(",").map((s) => s.trim()).filter(Boolean);
const count = (v: string | undefined, flag: string): number | string | undefined => {
  if (v === undefined) return undefined;
  return /^\d+$/.test(v) ? Number(v) : `${flag} takes a whole number`;
};

/** The plan flags of a create or a scope act. A string answer is the refusal. */
function planOf(p: Args): Partial<WidePlan> | string {
  const plan: Partial<WidePlan> = {};
  for (const [flag, key] of [["--pilot-count", "pilot"], ["--at-once", "at_once"]] as const) {
    const n = count(one(p, flag), flag);
    if (typeof n === "string") return n;
    if (n !== undefined) plan[key] = n;
  }
  const ws = one(p, "--wave-size");
  if (ws !== undefined) { if (ws === "auto") plan.wave_size = null; else { const n = count(ws, "--wave-size"); if (typeof n === "string") return n; if (n !== undefined) plan.wave_size = n; } }
  if (p.flags.has("--ask-each-wave")) plan.ask_each_wave = true;
  if (p.flags.has("--no-ask-each-wave")) plan.ask_each_wave = false;
  if (p.flags.has("--no-draft")) plan.draft_pr = false;
  if (p.flags.has("--draft")) plan.draft_pr = true;
  const stop = one(p, "--stop-at");
  if (stop !== undefined) { const n = Number(stop.replace(/^\$/, "")); if (!Number.isFinite(n) || n <= 0) return "--stop-at takes an amount in dollars, above zero"; plan.stop_at_usd = n; }
  const per = count(one(p, "--per-owner"), "--per-owner");
  if (typeof per === "string") return per;
  if (per !== undefined) { if (per < 1) return "--per-owner takes a whole number, one or more"; plan.per_owner_open = per; }
  return plan;
}
/** --example commit:<repo>@<sha>, issue:<repo>#<n> or file:<repo>:<path>. A string answer is the refusal. */
function exampleOf(p: Args): { kind: "commit" | "issue" | "file"; ref: string } | null | string {
  const raw = one(p, "--example");
  if (raw === undefined) return null;
  const m = /^(commit|issue|file):(.+)$/s.exec(raw.trim());
  const ref = m?.[2]?.trim() ?? "";
  if (!m || !ref) return "--example takes commit:<repo>@<sha>, issue:<repo>#<number> or file:<repo>:<path>";
  const ok = m[1] === "commit" ? /^[^@\s]+@[0-9a-fA-F]{4,64}$/.test(ref) : m[1] === "issue" ? /^[^#\s]+#\d+$/.test(ref) : /^[^:\s]+:.+$/.test(ref);
  if (!ok) return `${m[1]} example: the form is ${m[1] === "commit" ? "<repo>@<sha>" : m[1] === "issue" ? "<repo>#<number>" : "<repo>:<path>"}`;
  return { kind: m[1] as "commit" | "issue" | "file", ref };
}
/** --sign "<words>", or "symbol:<name>" / "references:<name>" / "text:<words>". */
const signsOf = (p: Args): Sign[] => many(p, "--sign").map((raw, i) => {
  const m = /^(text|symbol|references):(.+)$/s.exec(raw);
  return { id: `s${i + 1}`, kind: (m?.[1] ?? "text") as Sign["kind"], query: (m?.[2] ?? raw).trim(), why: "given by the person who asked" };
});

// ---- words ----
const STAGE_WORDS: Record<WideStage, string> = {
  scoping: "Loki is reading the repositories.",
  scope_waiting: "Waiting for you: look at what was found, then let it go.",
  pilot: "Running the first few as a trial.",
  way_waiting: "Waiting for you: read the way the trial found, then approve it.",
  rolling: "Running the rest, wave by wave.",
  held: "Waiting for you: decide what happens to the ones that did not make it.",
  done: "Done.",
  stopped: "Stopped.",
};
const WAITING_FOR_PERSON = new Set<WideStage>(["scope_waiting", "way_waiting", "held", "done", "stopped"]);
const KIND_WORDS: Record<string, string> = {
  "wide.created": "started this change", "wide.scope.read": "read the repositories", "wide.scope.proposed": "proposed what applies", "wide.scope.changed": "changed the scope",
  "wide.scope.approved": "let the scope go", "wide.wave.started": "started a wave", "wide.item.started": "started a run", "wide.item.ended": "a run ended", "wide.wave.ended": "a wave ended",
  "wide.way.written": "wrote the way", "wide.way.edited": "edited the way", "wide.way.approved": "approved the way", "wide.held": "held the change", "wide.let_go": "let it go on",
  "wide.item.again": "sent one again", "wide.item.left_out": "left one out", "wide.stopped": "stopped the change", "wide.resumed": "let it go on after a stop", "wide.done": "finished", "wide.undo.planned": "worked out how to take it back", "wide.undo.applied": "took it back",
  "wide.scope.widened": "searched again with other words", "wide.owner.told": "told the owners on the pull request", "wide.ready": "marked pull requests ready for review",
  "wide.left.read": "looked for what is left of the old way", "wide.answer.started": "answered an owner on a pull request",
};
const eventLine = (e: WideEvent): string => {
  const d = e.data, text = (k: string): string => (typeof d[k] === "string" ? (d[k] as string) : "");
  const bits = [text("repo"), text("label"), text("why") || text("reason") || text("note") || text("said")].filter(Boolean).map((b) => flat(b, 120));
  return `${e.at.slice(0, 19).replace("T", " ")}  ${e.by.kind === "loki" ? "Loki" : e.by.id}: ${KIND_WORDS[e.kind] ?? e.kind}${bits.length ? ` (${bits.join("; ")})` : ""}`;
};

/** merged, said_no and not_started are absent from an older Hub. */
type ByOwner = { owner: string; repos: number; open: number; merged?: number; said_no?: number; not_started?: number };
const ownerLine = (b: ByOwner): string => [plural(b.repos, "repository", "repositories"), b.merged ? `${b.merged} merged` : "", b.open ? `${b.open} open now` : "", b.said_no ? `${b.said_no} said no` : "", b.not_started ? `${b.not_started} not started` : ""].filter(Boolean).join(", ");
type View = WideSummary & { needs?: unknown[]; can?: { act: boolean; whole?: boolean; start: boolean; why_not: string | null }; headline?: string; by_owner?: ByOwner[] };
const shortWho = (w: Who): string => (w.kind === "loki" ? "Loki" : w.id);

function readLine(v: View): string {
  const c = v.counts;
  return `Read ${c.read} of ${c.sources} repositories${c.unread ? `, ${c.unread} could not be read` : ""}: ${c.in} need this change, ${c.unsure} I am not sure about, ${c.out} do not${c.left_out ? `, ${c.left_out} left out by you` : ""}.`;
}
const LEFT_WORDS: Record<WideLeft["repos"][number]["what"], string> = { open: "in an open pull request", merged: "merged, but still in the copy on this machine", no_pr: "with no pull request", left_out: "left out by a person", said_no: "the owner said no", new: "in a repository added since", out: "in one that was not in scope" };
/** The newest try that made the change: a pass that answers an owner never stands for it. */
const tryOf = changeTry;
function boardWords(i: WideItem, stage: View["stage"]): string {
  const t = tryOf(i);
  if (i.state === "left_out") return `left out${i.reason ? ` (${flat(i.reason, 100)})` : ""}`;
  if (!t) {
    if (stage === "stopped") return "not started: the change was stopped";
    if (stage === "held") return "not started: the change is held";
    if (i.state === "waiting" && i.blocked) return `not started: ${flat(i.blocked, 160)}`;
    return i.state === "waiting" ? "waiting for the ones it depends on or a free slot" : "not started";
  }
  const pr = t.pr_url ? `, pull request ${t.pr_url}${t.pr_state ? ` (${t.pr_state})` : ""}` : "";
  if (i.state === "running" || t.ended_at === null) return `running, try ${t.n}${t.said ? `; ${flat(t.said, 120)}` : ""}`;
  return `${t.label ?? "ended with no label"}${pr}${t.said ? `; ${flat(t.said, 120)}` : ""}${t.n > 1 ? ` (try ${t.n})` : ""}${t.stood ? `; ${shortWho(t.stood)} let it stand` : ""}`;
}

const money = usdText;
const planLimits = (v: View): string[] => [
  ...(v.plan.stop_at_usd ? [`Stops starting runs at ${money(v.plan.stop_at_usd)}.`] : []),
  ...(v.plan.per_owner_open ? [`At most ${v.plan.per_owner_open} open pull requests for one owner.`] : []),
];
const readyNow = (items: readonly WideItem[]): WideItem[] => items.filter((i) => isGood(i) && tryOf(i)?.pr_state === "open" && tryOf(i)?.pr_draft === true);

function nextStep(v: View, items: readonly WideItem[]): string[] {
  const id = v.id;
  switch (v.stage) {
    case "scoping": return ["Next: it is still reading. Look again with: loki wide show " + id];
    case "scope_waiting": {
      const unsure = items.filter((i) => i.place === "unsure");
      return [
        ...(unsure.length ? [`Next: ${plural(unsure.length, "repository", "repositories")} ${unsure.length === 1 ? "is" : "are"} unsure (${unsure.map((i) => i.repo).join(", ")}). Move each in or out: loki wide scope ${id} --in <repo> --why "<reason>"   or   --out <repo> --why "<reason>"`] : []),
        `${unsure.length ? "Then" : "Next"}: to leave one out, loki wide scope ${id} --out <repo> --why "<reason>". To start, loki wide go ${id}`,
      ];
    }
    case "way_waiting": {
      const first = items.find((i) => i.wave === 0 && tryOf(i)?.run_id);
      return [...(first ? [`To see one real change before you decide: loki wide diff ${id} --repo ${first.repo}`] : []), `Next: read the way above. Change it with loki wide way ${id} --edit <file>, or approve it for all the rest with loki wide way ${id} --approve`];
    }
    case "stopped": return v.can?.whole === false ? [] : [`Go on with: loki wide go ${id}`];
    case "held": if (v.held?.kind === "owner_no") return [`Next: send them anyway with loki wide go ${id} --rest again (or --again <repo>), or leave them out with --rest leave-out (or --leave-out <repo>).`];
      if (v.held?.kind === "waits_merge") return [`Next: wait for the pull requests above to be merged, or let the others go now with: loki wide go ${id} --others [--use-version "<version>"]`];
      return v.held && v.held.repos.length === 0 ? [`Next: let it go on with loki wide go ${id}, or stop it with loki wide stop ${id}`] : [`Next: decide what happens to each that did not make it: loki wide again ${id} <repo> --note "<what to try>", or loki wide go ${id} --leave-out <repo> --stand <repo> --again <repo>, or --rest again|leave-out|stand for all of them.`];
    case "pilot": case "rolling": return [`It goes on as long as the command that carries it, or a Hub on this machine, is running. If that was stopped: loki wide run ${id}`, `Look again with: loki wide show ${id}   Stop it with: loki wide stop ${id}`];
    default: return v.stage === "done" ? [`To search again for what is left: loki wide look ${id}`, `To take it back: loki wide undo ${id}`] : [];
  }
}

function describe(v: View, items: readonly WideItem[], o: { hits: number; all: boolean; place: string | undefined }): string[] {
  const L: string[] = [`${v.id}: ${flat(v.text, 200)}`, STAGE_WORDS[v.stage], ""];
  if (v.stopped) L.splice(2, 0, `Stopped by ${shortWho(v.stopped.by)}: ${flat(v.stopped.reason, 200)}`);
  if (v.held) L.splice(2, 0, `Held. ${flat(v.held.why, 300)}${v.held.repos.length ? ` (${v.held.repos.join(", ")})` : ""}`);
  if (v.can && !v.can.start && v.can.why_not) L.splice(2, 0, `This Hub cannot start runs: ${v.can.why_not}`);
  if (v.stage === "scoping" && v.counts.sources === 0) return [...L, ...nextStep(v, items)];
  L.push(readLine(v));
  if (v.headline) L.push(v.headline);
  const show = (place: string): WideItem[] => items.filter((i) => i.place === place);
  const hitLines = (i: WideItem): string[] => i.hits.slice(0, o.hits).map((h) => `      ${h.path}:${h.line}  ${flat(h.text, 140)}`).concat(o.hits > 0 && i.hits_total > Math.min(o.hits, i.hits.length) ? [`      and ${i.hits_total - Math.min(o.hits, i.hits.length)}${i.hits_more ? " or more" : ""} more`] : []);
  const row = (i: WideItem, extra = ""): string[] => [`  ${i.repo}${extra}${i.owners.length ? `   owner: ${i.owners.slice(0, 3).join(", ")}` : ""}`, ...(i.reason ? [`      ${flat(i.reason, 200)}`] : []), ...(i.parts && i.parts.length > 1 ? [`      ${i.parts.length} packages with matching lines: ${i.parts.slice(0, 5).map((x) => `${x.path} (${x.hits})`).join(", ")}${i.parts.length > 5 ? " and more" : ""}`] : []), ...hitLines(i)];
  const listed = o.place ?? "";
  if (!listed || listed === "in") { const g = show("in"); if (g.length) L.push("", `Need this change (${g.length}):`, ...g.flatMap((i) => row(i, i.wave === null ? "" : i.wave === 0 ? "   (first few)" : `   (wave ${i.wave})`))); }
  if (!listed || listed === "unsure") { const g = show("unsure"); if (g.length) L.push("", `Not sure (${g.length}), yours to decide:`, ...g.flatMap((i) => row(i))); }
  if (!listed || listed === "unread") { const g = show("unread"); if (g.length) L.push("", `Could not be read (${g.length}):`, ...g.flatMap((i) => row(i))); }
  if (listed === "out" || o.all) { const g = show("out"); if (g.length) L.push("", `Do not need it (${g.length}):`, ...g.map((i) => `  ${i.repo}   ${flat(i.reason, 120)}`)); }
  else if (!listed) { const g = show("out"); if (g.length) L.push("", `${plural(g.length, "repository", "repositories")} ${g.length === 1 ? "does" : "do"} not need it. List them with: loki wide show ${v.id} --place out`); }
  if (v.example) L.push("", `An example was given: ${v.example.kind} ${flat(v.example.ref, 120)} (read as data, fingerprint ${v.example.text_sha256.slice(0, 12)}).`);
  if (v.rounds?.length) L.push("", `Searched ${plural(v.rounds.length, "more time")} with other words:`, ...v.rounds.map((r) => `  Round ${r.n}, from what was ${r.from === "found" ? "found" : r.from === "pilot" ? "changed by the first few" : "added by a person"}: ${r.signs_added.length ? `looked for ${r.signs_added.map((x) => `"${flat(x, 60)}"`).join(", ")}` : "no new words"}; ${r.moved.length ? `moved ${r.moved.slice(0, 8).join(", ")}${r.moved.length > 8 ? ` and ${r.moved.length - 8} more` : ""}` : "moved nothing"}.`));
  if (v.stage === "scope_waiting" && (!listed || listed === "out")) {
    const sample = items.filter((i) => i.sampled && i.place === "out").map((i) => i.repo);
    if (sample.length) L.push("", `Check these ${sample.length} I left out: ${sample.join(", ")}.`, `  If one of them needs the change: loki wide scope ${v.id} --in <repo> --why "<reason>"`);
  }
  if ((v.stage === "scope_waiting" || v.stage === "way_waiting") && v.counts.in > 0) {
    const pilot = v.waves.find((w) => w.n === 0)?.repos.length ?? 0;
    L.push("", `The plan: ${v.forecast ? forecastText(v.forecast, { ...v.plan, pilot }) : `${plural(v.counts.in, "run")}, ${v.plan.at_once} at once.`}`, ...planLimits(v).map((l) => `  ${l}`));
    if (v.by_owner?.length) L.push("  By owner:", ...v.by_owner.slice(0, 12).map((b) => `    ${b.owner}: ${ownerLine(b)}`), ...(v.by_owner.length > 12 ? [`    and ${v.by_owner.length - 12} more owners`] : []));
    if (pilot > 0) L.push(`  ${pilot === 1 ? "The first one is a draft pull request" : `The first ${pilot} are draft pull requests`} and nobody is told until you approve the way.`);
  }
  if (v.held?.kind === "waits_merge" && v.held.waits?.length) L.push("", ...v.held.waits.map((w) => `  ${w.repo} waits for its pull request to be merged${w.pr_url ? ` (${w.pr_url})` : ""}${w.owners.length ? `, owners: ${w.owners.slice(0, 4).join(", ")}` : ""}`));
  if (v.stage === "held") {
    const groups = reasonGroups(items.filter((i) => i.state === "ended" && !isGood(i)));
    for (const g of groups.filter((x) => x.repos.length > 1)) L.push("", `${g.repos.length} did not make it for the same reason: ${flat(g.why, 200)}`, `  ${g.repos.slice(0, 12).join(", ")}${g.repos.length > 12 ? ` and ${g.repos.length - 12} more` : ""}`, `  To try them again with a note: loki wide go ${v.id} --again <repo> --note "<what to try>", or leave them out with --leave-out <repo>`);
  }
  const said = items.filter((i) => tryOf(i)?.pr_state === "closed");
  if (said.length) L.push("", `The owner said no (${said.length}); these are never reopened or sent again by "again all":`, ...said.map((i) => `  ${i.repo}${tryOf(i)?.owner_said ? `: ${flat(tryOf(i)!.owner_said!, 160)}` : ""}`));
  if (v.left?.repos.length) L.push("", `What is left of the old way (searched ${v.left.at.slice(0, 16).replace("T", " ")}):`, ...v.left.repos.slice(0, 20).map((r) => `  ${r.repo}: ${plural(r.places, "place")} (${LEFT_WORDS[r.what]})`), ...(v.left.repos.length > 20 ? [`  and ${v.left.repos.length - 20} more repositories`] : []));
  const worked = items.filter((i) => i.place === "in" || i.state !== "none");
  if (worked.some((i) => i.wave !== null)) {
    const waves = [...new Set(worked.filter((i) => i.wave !== null).map((i) => i.wave as number))].sort((a, b) => a - b);
    L.push("", "Order:", ...waves.map((w) => `  ${w === 0 ? "First few (the trial)" : `Wave ${w}`}: ${worked.filter((i) => i.wave === w).map((i) => i.repo).join(", ")}`));
  }
  if (worked.some((i) => i.state !== "none")) {
    const c = v.counts;
    L.push("", `Progress: ${c.good} good, ${c.not_good} not good, ${c.running} running, ${c.waiting} waiting, ${Math.max(0, c.in - c.good - c.not_good - c.running - c.waiting)} not started. Pull requests: ${c.pr_open} open, ${c.pr_merged} merged, ${c.pr_closed} closed. ${c.spent_usd === null ? (c.unpriced ? `Cost not measured for ${plural(c.unpriced, "run")}.` : "") : `Spent $${c.spent_usd.toFixed(2)}.`}`.trimEnd());
    // once the change stands still, a repository it never reached is named with that, not only counted
    L.push(...worked.filter((i) => i.state !== "none" || ["stopped", "held", "done"].includes(v.stage)).map((i) => `  ${i.repo}: ${boardWords(i, v.stage)}${i.note ? `   note: ${flat(i.note, 100)}` : ""}`));
  }
  if (v.way) {
    L.push("", `The way${v.way.approved_by ? ` (approved by ${shortWho(v.way.approved_by)})` : " (not approved yet)"}:`, ...v.way.text.split("\n").map((l) => `  ${l}`));
    if (v.way.not_shown.length) L.push("  What the first few did not show:", ...v.way.not_shown.map((n) => `    - ${flat(n, 200)}`));
  }
  const ready = readyNow(items);
  return [...L, "", ...(ready.length ? [`${plural(ready.length, "verified pull request")} ${ready.length === 1 ? "is" : "are"} still a draft. To mark them ready for review: loki wide ready ${v.id}`] : []), ...nextStep(v, items)];
}

// ---- the two ways to reach a record ----
interface Backend {
  readonly hub: boolean;
  create(i: { text: string; only: string[] | null; signs: Sign[]; plan: Partial<WidePlan>; example: { kind: "commit" | "issue" | "file"; ref: string } | null }): Promise<{ id: string } | { refused: string }>;
  list(all: boolean): Promise<View[]>;
  view(id: string): Promise<View | null>;
  items(id: string): Promise<WideItem[]>;
  events(id: string, after: number): Promise<WideEvent[]>;
  act(id: string, a: WideAct): Promise<ActAnswer>;
  undo(id: string, o: { apply: boolean; only: string[] | null }): Promise<UndoLine[] | { refused: string; code: string | null }>;
  /** Search again for what is left of the old way; answers the view. */
  look(id: string): Promise<View | { refused: string }>;
  /** Mark the verified draft pull requests ready for review. */
  ready(id: string, repos: string[] | null): Promise<{ marked: string[]; not: { repo: string; why: string }[] } | { refused: string; code: string | null }>;
  /** The change one repository's run made. */
  diff(id: string, repo: string): Promise<{ repo: string; run_id: string; diff: string; cut: boolean } | { refused: string }>;
  /** Local only: carry the change on until it waits for a person. Returns an exit code. */
  carry(id: string, say: (s: string) => void): Promise<number>;
  resolve(arg: string | undefined): Promise<string | null>;
}
const NEWEST_OPEN = (vs: View[]): string | null => vs.find((v) => v.stage !== "done" && v.stage !== "stopped")?.id ?? null;
const personOf = (): Who => ({ kind: "person", id: userInfo().username });

function localBackend(env: NodeJS.ProcessEnv): Backend {
  const deps: WideDeps = localDeps(env);
  const holder = `loki wide (process ${process.pid})`;
  const refOf = (arg: string): WideRef | null => {
    const refs = allRefs(), exact = refs.find((r) => r.id === arg);
    if (exact) return exact;
    const near = refs.filter((r) => r.id.startsWith(arg));
    return near.length === 1 ? near[0]! : null;
  };
  const notYours = (rec: WideRecord): string | null => (rec.asker !== null ? "This change was made by a person signed in to a Hub. Open it there." : null);
  const gone = (id: string): ActAnswer => ({ ok: false, status: 404, code: "no_repo", error: `No wide change ${id}. See them with: loki wide list` });
  const busy = (by: string): ActAnswer => ({ ok: false, status: 409, code: "not_waiting", error: `Another process is working on this change (${by}). Wait for it, or look with: loki wide show` });
  return {
    hub: false,
    resolve: async (arg) => (arg ? (refOf(arg)?.id ?? null) : NEWEST_OPEN(listRecords(null).map((r) => summary(r)))),
    create: async (i) => {
      if (i.example) return { refused: "An example is read with the sign-in of a Hub. Start one with loki dashboard and say it again, or leave --example out." };
      if (i.text.trim() === "") return { refused: "Say what to change, in a sentence." };
      if (i.text.length > TEXT_MAX) return { refused: `The text is ${i.text.length} characters; the limit is ${TEXT_MAX}.` };
      const layer = await openLayer(env, { create: false }).catch(() => null);
      if (!layer) return { refused: "Add repositories first: loki knowledge add <folder or address>" };
      const n = layer.k.store.sources().filter((s) => s.kind === "code").length;
      layer.close();
      if (n === 0) return { refused: "Add repositories first: loki knowledge add <folder or address>" };
      return { id: openWide({ text: i.text, by: personOf(), org: null, asker: null, only: i.only, signs: i.signs, plan: i.plan, at: deps.now() }, deps).id };
    },
    list: async (all) => listRecords(null).filter((r) => all || (r.stage !== "done" && r.stage !== "stopped")).map((r) => summary(r)),
    view: async (id) => { const r = refOf(id), rec = r ? load(r) : null; return rec ? { ...summary(rec), headline: headline(rec), by_owner: byOwner(rec) } : null; },
    look: async (id) => {
      const ref = refOf(id);
      if (!ref) return { refused: `No wide change ${id}. See them with: loki wide list` };
      const res = await locked(ref, holder, async (): Promise<View | { refused: string }> => {
        const rec = load(ref);
        if (!rec) return { refused: `No wide change ${id}.` };
        const no = notYours(rec);
        if (no) return { refused: no };
        if (rec.stage === "scoping" || rec.signs.length === 0) return { refused: "There is nothing to look for again yet: Loki has no words for this change." };
        await lookMachine(rec, deps, personOf());
        return { ...summary(rec), headline: headline(rec), by_owner: byOwner(rec) };
      });
      return res.ok ? res.value : { refused: `Another process is working on this change (${res.held_by}). Wait for it, or look with: loki wide show` };
    },
    ready: async (id, repos) => {
      const ref = refOf(id);
      if (!ref) return { refused: `No wide change ${id}. See them with: loki wide list`, code: "no_repo" };
      const res = await locked(ref, holder, async () => {
        const rec = load(ref);
        if (!rec) return { refused: `No wide change ${id}.`, code: "no_repo" as string | null };
        const no = notYours(rec);
        if (no) return { refused: no, code: "not_yours" as string | null };
        if (!mayTell(rec)) return { refused: "Pull requests are marked ready once the way is approved.", code: "not_waiting" as string | null };
        const want = repos ? new Set(repos.map((r) => r.toLowerCase())) : null;
        const marked: string[] = [], not: { repo: string; why: string }[] = [], ready = new Set(readyNow(rec.items).map((i) => i.repo.toLowerCase()));
        for (const w of want ?? []) if (!rec.items.some((i) => i.repo.toLowerCase() === w)) not.push({ repo: w, why: "This change has no such repository." });
        for (const item of rec.items.filter((i) => !want || want.has(i.repo.toLowerCase()))) {
          if (!ready.has(item.repo.toLowerCase())) { if (want) not.push({ repo: item.repo, why: "It has no verified draft pull request." }); continue; }
          const t = tryOf(item)!;
          const r = item.folder && t.run_id && t.pr_url ? await markReady(item.folder, t.run_id, t.pr_url, null, env) : { ok: false, said: "Its run is not on this machine." };
          if (r.ok) { t.pr_draft = false; marked.push(item.repo); } else not.push({ repo: item.repo, why: r.said ?? "It could not be marked ready." });
        }
        if (marked.length) { rec.seq += 1; deps.emit(rec, { seq: rec.seq, at: deps.now(), kind: "wide.ready", by: personOf(), data: { repos: marked } }); }
        deps.save(rec);
        return { marked, not };
      });
      return res.ok ? res.value : { refused: `Another process is working on this change (${res.held_by}).`, code: null };
    },
    diff: async (id, repo) => {
      const ref = refOf(id), rec = ref ? load(ref) : null;
      if (!rec) return { refused: `No wide change ${id}. See them with: loki wide list` };
      if (notYours(rec)) return { refused: notYours(rec)! };
      const item = rec.items.find((i) => i.repo.toLowerCase() === repo.toLowerCase());
      const t = item ? [...item.tries].reverse().find((x) => x.run_id && x.kind !== "answer") : undefined;
      if (!item || !t?.run_id || !item.folder) return { refused: `${repo} has no run to show a change from.` };
      const d = runDiff(item.folder, t.run_id);
      return d ? { repo: item.repo, run_id: t.run_id, ...d } : { refused: `Run ${t.run_id} left no branch in ${item.folder} to read a change from.` };
    },
    items: async (id) => { const r = refOf(id); return (r ? load(r)?.items : null) ?? []; },
    events: async (id, after) => { const r = refOf(id); return r ? readEvents(r, after) : []; },
    act: async (id, a) => {
      const ref = refOf(id);
      if (!ref) return gone(id);
      const res = await locked(ref, holder, async (): Promise<ActAnswer> => {
        const rec = load(ref);
        if (!rec) return gone(id);
        const no = notYours(rec);
        if (no) return { ok: false, status: 403, code: "not_yours", error: no };
        return act(rec, a, personOf(), deps, null);
      });
      return res.ok ? res.value : busy(res.held_by);
    },
    undo: async (id, o) => {
      const ref = refOf(id);
      if (!ref) return { refused: `No wide change ${id}. See them with: loki wide list`, code: "no_repo" };
      const res = await locked(ref, holder, async () => {
        const rec = load(ref);
        if (!rec) return { refused: `No wide change ${id}.`, code: "no_repo" as string | null };
        const no = notYours(rec);
        if (no) return { refused: no, code: "not_yours" as string | null };
        return undoMachine(rec, { apply: o.apply, only: o.only }, personOf(), deps, null);
      });
      return res.ok ? res.value : { refused: `Another process is working on this change (${res.held_by}).`, code: null };
    },
    carry: async (id, say) => {
      const ref = refOf(id);
      if (!ref) return fail(`No wide change ${id}.`);
      let stopping = false;
      const onInt = (): void => { stopping = true; };
      process.once("SIGINT", onInt);
      let seen = snapshot(load(ref));
      try {
        for (;;) {
          const res = await locked(ref, holder, async () => {
            const rec = load(ref);
            if (!rec) return null;
            if (notYours(rec)) return "not_yours" as const;
            while (await step(rec, deps)) { /* until nothing changes */ }
            return rec;
          });
          if (!res.ok) { say(`Another process is carrying this change (${res.held_by}). Look with: loki wide show ${id}`); return 3; }
          const rec = res.value;
          if (!rec) return fail(`No wide change ${id}.`);
          if (rec === "not_yours") return fail("This change was made by a person signed in to a Hub. Open it there.", 4);
          const now = snapshot(rec);
          for (const l of progress(seen, now)) say(l);
          seen = now;
          if (WAITING_FOR_PERSON.has(rec.stage)) return 0;
          if (stopping) { say(`Stopped watching. The runs that are going keep going. Carry on with: loki wide run ${id}`); return 130; }
          await sleep(2000);
          if (stopping) { say(`Stopped watching. The runs that are going keep going. Carry on with: loki wide run ${id}`); return 130; }
        }
      } finally { process.off("SIGINT", onInt); }
    },
  };
}

/** What changed between two looks at a record, as sentences: the stage, and each repository's try. */
interface Snap { stage: WideStage; held: string | null; tries: Map<string, string> }
function snapshot(rec: WideRecord | null): Snap {
  const tries = new Map<string, string>();
  for (const i of rec?.items ?? []) { const t = tryOf(i); if (t) tries.set(i.repo, `${t.n}|${t.ended_at ? "ended" : "going"}|${t.label ?? ""}|${t.said ?? ""}|${t.pr_url ?? ""}|${t.pr_state ?? ""}`); }
  return { stage: rec?.stage ?? "scoping", held: rec?.held?.why ?? null, tries };
}
function progress(a: Snap, b: Snap): string[] {
  const L: string[] = [];
  for (const [repo, now] of b.tries) {
    const was = a.tries.get(repo);
    if (was === now) continue;
    const [n, state, label, said, pr, prState] = now.split("|") as [string, string, string, string, string, string];
    if (!was || was.split("|")[0] !== n) L.push(`${repo}: started (try ${n}).`);
    if (state === "ended") L.push(`${repo}: ${label || "ended with no label"}${pr ? `, pull request ${pr}${prState ? ` (${prState})` : ""}` : ""}${said ? `; ${said}` : ""}.`);
    else if (said && was?.split("|")[3] !== said) L.push(`${repo}: ${said}`);
  }
  if (b.stage !== a.stage && !WAITING_FOR_PERSON.has(b.stage)) L.push(STAGE_WORDS[b.stage]); // a stop that waits for a person is shown by the answer that follows
  return L;
}

function hubBackend(base: string, env: NodeJS.ProcessEnv): Backend {
  const headers = { ...hubHeaders(env, base), "content-type": "application/json", accept: "application/json" };
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
    let r: Response;
    try { r = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); } catch { throw new Error("The Loki Hub did not answer. Start it with loki dashboard, or stop it to run this on its own."); }
    let json: Record<string, unknown> = {};
    try { json = (await r.json()) as Record<string, unknown>; } catch { json = {}; }
    if (r.status === 404 && json["error"] === undefined && path.startsWith("/v1/wide")) json = { error: "This Hub does not know loki wide yet. Update it, or stop it to run this on its own.", code: "hub_old" };
    return { status: r.status, json };
  };
  const toAnswer = (r: { status: number; json: Record<string, unknown> }): ActAnswer => r.status < 300
    ? { ok: true }
    : { ok: false, status: ([400, 403, 404, 409].includes(r.status) ? r.status : 409) as 400 | 403 | 404 | 409, code: String(r.json["code"] ?? "not_waiting") as never, error: String(r.json["error"] ?? `The Hub answered ${r.status}.`), ...(Array.isArray(r.json["repos"]) ? { repos: (r.json["repos"] as unknown[]).map(String) } : {}) };
  const enc = encodeURIComponent;
  const list = async (all: boolean): Promise<View[]> => {
    const r = await call("GET", `/v1/wide?state=${all ? "all" : "open"}`);
    if (r.status >= 300) throw new Error(String(r.json["error"] ?? `The Hub answered ${r.status}.`));
    return (r.json["wide"] as View[] | undefined) ?? [];
  };
  return {
    hub: true,
    resolve: async (arg) => {
      if (arg) return arg;
      return NEWEST_OPEN(await list(false));
    },
    create: async (i) => {
      const r = await call("POST", "/v1/wide", { text: i.text, ...(i.only ? { only: i.only } : {}), ...(i.signs.length ? { signs: i.signs } : {}), plan: i.plan, ...(i.example ? { example: i.example } : {}) });
      return r.status === 201 && typeof r.json["id"] === "string" ? { id: r.json["id"] } : { refused: String(r.json["error"] ?? `The Hub answered ${r.status}.`) };
    },
    list,
    view: async (id) => { const r = await call("GET", `/v1/wide/${enc(id)}`); if (r.status === 404 && r.json["code"] !== "hub_old") return null; if (r.status >= 300) throw new Error(String(r.json["error"] ?? `The Hub answered ${r.status}.`)); return r.json as unknown as View; },
    items: async (id) => {
      const all: WideItem[] = [];
      for (let cursor: string | null = null, first = true; first || cursor; first = false) {
        const r = await call("GET", `/v1/wide/${enc(id)}/items${cursor ? `?cursor=${enc(cursor)}` : ""}`);
        if (r.status >= 300) throw new Error(String(r.json["error"] ?? `The Hub answered ${r.status}.`));
        all.push(...((r.json["items"] as WideItem[] | undefined) ?? []));
        cursor = typeof r.json["next"] === "string" ? r.json["next"] : null;
      }
      return all;
    },
    events: async (id, after) => { const r = await call("GET", `/v1/wide/${enc(id)}/events?after=${after}`); if (r.status >= 300) throw new Error(String(r.json["error"] ?? `The Hub answered ${r.status}.`)); return (r.json["events"] as WideEvent[] | undefined) ?? []; },
    act: async (id, a) => {
      const p = `/v1/wide/${enc(id)}`;
      if (a.act === "scope") return toAnswer(await call("POST", `${p}/scope`, { ...(a.set ? { set: a.set } : {}), ...(a.pilot ? { pilot: a.pilot } : {}), ...(a.plan ? { plan: a.plan } : {}), ...(a.go ? { go: true } : {}) }));
      if (a.act === "way") return toAnswer(await call("POST", `${p}/way`, { ...(a.text !== undefined ? { text: a.text } : {}), ...(a.approve ? { approve: true } : {}) }));
      if (a.act === "go") return toAnswer(await call("POST", `${p}/go`, { ...(a.items ? { items: a.items.map((x) => ({ repo: x.repo, do: x.do, ...(x.note ? { note: x.note } : {}) })) } : {}), ...(a.all ? { all: a.all } : {}), ...(a.note ? { note: a.note } : {}), ...(a.others ? { others: true } : {}), ...(a.use_version ? { use_version: a.use_version } : {}) }));
      return toAnswer(await call("POST", `${p}/stop`, { reason: a.reason }));
    },
    undo: async (id, o) => {
      const r = await call("POST", `/v1/wide/${enc(id)}/undo`, { ...(o.apply ? { apply: true } : {}), ...(o.only ? { repos: o.only } : {}) });
      if (r.status >= 300) return { refused: String(r.json["error"] ?? `The Hub answered ${r.status}.`), code: typeof r.json["code"] === "string" ? r.json["code"] : null };
      return ((r.json["plan"] as UndoLine[] | undefined) ?? []);
    },
    look: async (id) => { const r = await call("POST", `/v1/wide/${enc(id)}/look`, {}); return r.status < 300 ? (r.json as unknown as View) : { refused: String(r.json["error"] ?? `The Hub answered ${r.status}.`) }; },
    ready: async (id, repos) => {
      const r = await call("POST", `/v1/wide/${enc(id)}/ready`, repos ? { repos } : {});
      if (r.status >= 300) return { refused: String(r.json["error"] ?? `The Hub answered ${r.status}.`), code: typeof r.json["code"] === "string" ? r.json["code"] : null };
      return { marked: ((r.json["marked"] as unknown[] | undefined) ?? []).map(String), not: ((r.json["not"] as { repo?: unknown; why?: unknown }[] | undefined) ?? []).map((x) => ({ repo: String(x.repo), why: String(x.why) })) };
    },
    diff: async (id, repo) => {
      const r = await call("GET", `/v1/wide/${enc(id)}/diff?repo=${enc(repo)}`);
      return r.status < 300 ? { repo: String(r.json["repo"] ?? repo), run_id: String(r.json["run_id"] ?? ""), diff: String(r.json["diff"] ?? ""), cut: r.json["cut"] === true } : { refused: String(r.json["error"] ?? `The Hub answered ${r.status}.`) };
    },
    carry: async (id, say) => { say(`The Hub carries this on by itself. Look with: loki wide show ${id}`); return 0; },
  };
}

// ---- printing the answers ----
const printAnswer = (a: Exclude<ActAnswer, { ok: true }>, json: boolean): number => {
  if (json) out(JSON.stringify({ refused: a.code, message: a.error, ...(a.repos ? { repos: a.repos } : {}) }));
  else { process.stderr.write(`${a.error}\n`); if (a.repos?.length) process.stderr.write(`  ${a.repos.join(", ")}\n`); }
  return a.status === 403 ? 4 : 1;
};

async function showOne(b: Backend, id: string, p: Args, json: boolean): Promise<number> {
  const v = await b.view(id);
  if (!v) return fail(`No wide change ${id}. See them with: loki wide list`);
  let items = await b.items(id);
  const place = one(p, "--place"), state = one(p, "--state"), repo = one(p, "--repo")?.toLowerCase(), wave = one(p, "--wave"), owner = one(p, "--owner")?.toLowerCase();
  if (place) items = items.filter((i) => i.place === place);
  if (state) items = items.filter((i) => i.state === state);
  if (repo) items = items.filter((i) => i.repo.toLowerCase() === repo);
  if (wave !== undefined) items = items.filter((i) => String(i.wave) === wave);
  if (owner) items = items.filter((i) => i.owners.some((o) => o.toLowerCase() === owner));
  if (json) { out(JSON.stringify({ ...v, items }, null, 2)); return 0; }
  const hits = one(p, "--hits") !== undefined ? Number(one(p, "--hits")) || 0 : v.stage === "scope_waiting" ? 3 : 0;
  describe(v, items, { hits, all: p.flags.has("--all"), place }).forEach((l) => out(l));
  return 0;
}

/** After an act: carry on (local), then show where it stands. */
async function after(b: Backend, id: string, p: Args, json: boolean): Promise<number> {
  const say = (s: string): void => void (json ? process.stderr.write(`${s}\n`) : out(s));
  const rc = p.flags.has("--no-wait") ? 0 : await b.carry(id, say);
  const shown = await showOne(b, id, parse([]), json);
  return rc !== 0 ? rc : shown;
}

async function createFlow(b: Backend, p: Args, json: boolean): Promise<number> {
  const text = p.words.join(" ").trim();
  const plan = planOf(p);
  if (typeof plan === "string") return fail(plan, 2);
  const only = one(p, "--only") ? names(one(p, "--only")!) : null;
  const example = exampleOf(p);
  if (typeof example === "string") return fail(example, 2);
  const made = await b.create({ text, only, signs: signsOf(p), plan, example });
  if ("refused" in made) return fail(made.refused, made.refused.startsWith("Add repositories first") ? 4 : 2);
  const say = (s: string): void => void (json ? process.stderr.write(`${s}\n`) : out(s));
  say(`Started ${made.id}. Reading the repositories.`);
  if (b.hub) for (;;) { const v = await b.view(made.id); if (v && v.stage !== "scoping") break; await sleep(1000); } else await b.carry(made.id, say);
  return showOne(b, made.id, parse([]), json);
}

export async function runWide(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") { out(WIDE_USAGE.trimEnd()); return 0; }
  const sub = (WIDE_COMMANDS as readonly string[]).includes(argv[0]!) ? (argv[0] as (typeof WIDE_COMMANDS)[number]) : null;
  const p = parse(sub ? argv.slice(1) : argv);
  const json = p.flags.has("--json");
  if (p.flags.has("--help") || p.flags.has("-h")) { out(WIDE_USAGE.trimEnd()); return 0; }
  if (p.bad) return fail(`unknown or incomplete flag '${p.bad}'\n${WIDE_USAGE}`, 2);
  const writes = sub === null || ["scope", "go", "way", "again", "stop", "undo", "run", "ready", "look"].includes(sub);
  const readsOnly = sub === "way" && !p.flags.has("--edit") && !p.flags.has("--approve");
  if (sub !== null && writes && argv.at(-1) === "help" && p.words.at(-1) === "help") { out(WIDE_USAGE.trimEnd()); return 0; } // `loki wide go <id> help` asks; bin/loki passes it on because wide takes sentences
  if (writes && !readsOnly && agentSeated(env)) return fail("An agent cannot start, decide, stop or take back a wide change. A person does that: run it yourself, or ask the person to.", 4);
  if (sub === null && p.words.join(" ").trim() === "") return fail(`say what to change\n${WIDE_USAGE}`, 2);

  const url = await discoverControlUrl(env).catch(() => null);
  let b = url ? hubBackend(url, env) : localBackend(env);
  try {
    // A Hub that other machines reach starts no runs. This command then carries the owner's own change from here, on the machine that holds the checkouts.
    if (b.hub && writes && !readsOnly && sub !== null && sub !== "undo") {
      const id = await b.resolve(p.words[0]), v = id ? await b.view(id) : null;
      if (v?.can && !v.can.start) { const here = localBackend(env); if (v && (await here.view(v.id))) b = here; }
    }
    if (sub === null) return await createFlow(b, p, json);
    if (sub === "list") {
      const vs = await b.list(p.flags.has("--all"));
      if (json) { out(JSON.stringify({ wide: vs }, null, 2)); return 0; }
      if (vs.length === 0) { out(`No wide change ${p.flags.has("--all") ? "yet" : "in progress"}. Start one with: loki wide "<what to change>"`); return 0; }
      for (const v of vs) out(`${v.id}  ${v.stage.padEnd(13)} ${String(v.counts.in).padStart(3)} in, ${String(v.counts.good).padStart(3)} good, ${String(v.counts.not_good).padStart(2)} not good  ${flat(v.text, 70)}`);
      return 0;
    }
    const id = await b.resolve(p.words[0]);
    if (!id) return fail(p.words[0] ? `No wide change ${p.words[0]}. See them with: loki wide list` : `No wide change is in progress. Start one with: loki wide "<what to change>"`);
    if (sub === "show") return await showOne(b, id, p, json);
    if (sub === "look") {
      const r = await b.look(id);
      if ("refused" in r) return fail(r.refused);
      return await showOne(b, id, parse([]), json);
    }
    if (sub === "ready") {
      const r = await b.ready(id, one(p, "--repo") ? names(one(p, "--repo")!) : null);
      if ("refused" in r) { if (json) out(JSON.stringify({ refused: r.code, message: r.refused })); else process.stderr.write(`${r.refused}\n`); return r.code === "person_only" || r.code === "not_yours" ? 4 : 1; }
      if (json) { out(JSON.stringify(r, null, 2)); return r.marked.length === 0 && r.not.length > 0 ? 1 : 0; }
      out(r.marked.length ? `Marked ${plural(r.marked.length, "pull request")} ready for review: ${r.marked.join(", ")}.` : "No pull request was marked ready.");
      for (const n of r.not) out(`  ${n.repo}: ${flat(n.why, 200)}`);
      return r.marked.length === 0 && r.not.length > 0 ? 1 : 0;
    }
    if (sub === "diff") {
      const repo = one(p, "--repo");
      if (!repo) return fail(`say which repository: loki wide diff ${id} --repo <name>`, 2);
      const r = await b.diff(id, repo);
      if ("refused" in r) return fail(r.refused);
      if (json) { out(JSON.stringify(r, null, 2)); return 0; }
      out(`${r.repo}, run ${r.run_id}${r.cut ? " (cut at 60 KB)" : ""}`);
      out(r.diff.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""));
      return 0;
    }
    if (sub === "events") {
      const evs = await b.events(id, Number(one(p, "--after") ?? 0) || 0);
      if (json) out(JSON.stringify({ events: evs }, null, 2)); else evs.forEach((e) => out(eventLine(e)));
      return 0;
    }
    if (sub === "run") return await after(b, id, p, json);
    if (sub === "way" && readsOnly) {
      const v = await b.view(id);
      if (!v) return fail(`No wide change ${id}.`);
      if (json) { out(JSON.stringify({ way: v.way ?? null }, null, 2)); return 0; }
      if (!v.way) { out("The way is not written yet. It is written from the first few runs, once they have ended."); return 0; }
      out(`${v.way.approved_by ? `Approved by ${shortWho(v.way.approved_by)}` : "Not approved yet"}. Written from ${plural(v.way.from_runs.length, "run")}.`); v.way.text.split("\n").forEach((l) => out(`  ${l}`));
      if (v.way.not_shown.length) { out("What the first few did not show:"); v.way.not_shown.forEach((n) => out(`  - ${flat(n, 200)}`)); }
      return 0;
    }
    if (sub === "undo") return await undoFlow(b, id, p, json, env);

    let a: WideAct;
    if (sub === "scope") {
      const plan = planOf(p);
      if (typeof plan === "string") return fail(plan, 2);
      const why = one(p, "--why");
      const set = p.order.filter(([f]) => f === "--in" || f === "--out").flatMap(([f, v]) => names(v).map((repo) => ({ repo, to: (f === "--in" ? "in" : "out") as "in" | "out", reason: why ?? "" })));
      if (set.length && !why) return fail('say why with --why "<reason>"; it is kept with who said it', 2);
      const pilot = one(p, "--pilot") ? names(one(p, "--pilot")!) : undefined;
      if (!set.length && !pilot && !Object.keys(plan).length && !p.flags.has("--go")) return await showOne(b, id, p, json);
      a = { act: "scope", ...(set.length ? { set } : {}), ...(pilot ? { pilot } : {}), ...(Object.keys(plan).length ? { plan } : {}), ...(p.flags.has("--go") ? { go: true } : {}) };
    } else if (sub === "go") {
      const v = await b.view(id);
      if (!v) return fail(`No wide change ${id}.`);
      if (v.stage === "stopped" && ["--again", "--leave-out", "--stand", "--rest", "--note", "--others", "--use-version"].some((f) => p.flags.has(f))) return fail(`This change is stopped. Let it go on with only: loki wide go ${id}`, 2);
      if (p.flags.has("--others") && v.stage !== "held") return fail("Nothing waits for a pull request to be merged, so there are no others to let go.", 2);
      if (v.stage === "scope_waiting") a = { act: "scope", go: true };
      else if (v.stage === "stopped") a = { act: "go" };
      else if (v.stage === "held") {
        if (p.flags.has("--others") && v.held?.kind !== "waits_merge") return fail("Nothing waits for a pull request to be merged, so there are no others to let go.", 2);
        const items = [...many(p, "--again").flatMap(names).map((repo) => ({ repo, do: "again" as AfterEnd, ...(one(p, "--note") ? { note: one(p, "--note")! } : {}) })), ...many(p, "--leave-out").flatMap(names).map((repo) => ({ repo, do: "leave_out" as AfterEnd })), ...many(p, "--stand").flatMap(names).map((repo) => ({ repo, do: "stand" as AfterEnd }))];
        const rest = one(p, "--rest")?.replace("-", "_");
        if (rest !== undefined && !["again", "leave_out", "stand"].includes(rest)) return fail("--rest takes again, leave-out or stand", 2);
        if (v.held?.kind === "owner_no" && (p.flags.has("--stand") || rest === "stand")) return fail("Send them anyway (--again) or leave them out (--leave-out).", 2);
        a = { act: "go", ...(items.length ? { items } : {}), ...(rest ? { all: rest as AfterEnd } : {}), ...(one(p, "--note") ? { note: one(p, "--note")! } : {}), ...(p.flags.has("--others") ? { others: true } : {}), ...(one(p, "--use-version") ? { use_version: one(p, "--use-version")! } : {}) };
      } else { out(`Nothing is waiting for go. ${STAGE_WORDS[v.stage]}`); return 0; }
    } else if (sub === "way") {
      if (p.flags.has("--edit") && p.flags.has("--approve")) return fail("Edit the way first, read it, then approve it: they are two steps.", 2);
      if (p.flags.has("--approve")) a = { act: "way", approve: true };
      else { let text: string; try { text = readFileSync(one(p, "--edit")!, "utf8"); } catch { return fail(`could not read ${one(p, "--edit")}`, 2); } a = { act: "way", text }; }
    } else if (sub === "again") {
      const repo = p.words[1];
      if (!repo) return fail(`say which repository: loki wide again <id> <repo> --note "<what to try>"`, 2);
      a = { act: "go", items: [{ repo, do: "again", ...(one(p, "--note") ? { note: one(p, "--note")! } : {}) }] };
    } else {
      a = { act: "stop", reason: one(p, "--reason") ?? "Stopped with loki wide stop." };
    }
    const ans = await b.act(id, a);
    if (!ans.ok) return printAnswer(ans, json);
    if (sub === "stop") { const code = await showOne(b, id, parse([]), json); return code; }
    return await after(b, id, p, json);
  } catch (e) {
    return fail((e as Error).message);
  }
}

async function undoFlow(b: Backend, id: string, p: Args, json: boolean, env: NodeJS.ProcessEnv): Promise<number> {
  const only = one(p, "--repo") ? names(one(p, "--repo")!).map((s) => s.toLowerCase()) : null;
  const apply = p.flags.has("--apply");
  const off = apply && !b.hub && env["LOKI_UNDO"] !== "1";
  const r = await b.undo(id, { apply: apply && !off, only });
  if ("refused" in r) { if (json) out(JSON.stringify({ refused: r.code, message: r.refused })); else process.stderr.write(`${r.refused}\n`); return r.code === "undo_off" ? 2 : 1; }
  const failed = apply && !off && r.some((l) => !l.can && l.command !== null); // a row with a command left to run was not taken back
  if (json) { out(JSON.stringify({ plan: r, applied: apply && !off }, null, 2)); return off ? 2 : failed ? 1 : 0; }
  if (r.length === 0) out("Nothing has been made yet, so there is nothing to take back.");
  for (const l of r) {
    out(`${l.repo}  (run ${l.run_id || "none"})`);
    out(`  ${l.what}`);
    out(l.can ? `  ${apply && !off ? "Done." : "It can be taken back."}${l.command && !apply ? `  To do it: ${l.command}` : ""}` : `  Not now: ${l.why_not ?? "it cannot be taken back."}${l.command ? `  To do it: ${l.command}` : ""}`);
  }
  if (off) { process.stderr.write("Taking a change back is off on this machine, so nothing was done. Turn it on with LOKI_UNDO=1 and run this again.\n"); return 2; }
  if (!apply && r.some((l) => l.can)) out(`This only lists. To do it: loki wide undo ${id} --apply`);
  return failed ? 1 : 0;
}
