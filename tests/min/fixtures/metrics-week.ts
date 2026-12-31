import "./home-guard.ts";
// The text of `loki metrics` for a weekly report: Asked, its stands and Came back, from a Hub and from a checkout with none. Called from
// tests/min/outcome-metrics.sh with the source root and an empty folder. New file: no fixture owns this command's text output.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , ROOT, DIR] = process.argv;
const { runMetrics } = await import(join(ROOT!, "loki-ts/src/commands/metrics.ts"));
const { STANDS } = await import(join(ROOT!, "loki-ts/src/measures/defs.ts"));

const leg = (n: string, ok: boolean, why: unknown = ""): void => console.log(ok ? `PASS ${n}` : `FAIL ${n}: ${JSON.stringify(why).slice(0, 1500)}`);
type Said = { code: number; out: string[]; err: string };
const said = async (dir: string, env: NodeJS.ProcessEnv, page?: unknown, status = 200): Promise<Said> => {
  let out = "", err = "";
  const w = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => ((out += s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => ((err += s), true)) as typeof process.stderr.write;
  // a stub: nothing is contacted
  const hub = (async () => new Response(JSON.stringify(page ?? {}), { status })) as unknown as typeof fetch;
  try { return { code: await runMetrics(["--days", "7"], env, hub, dir), out: out.split("\n"), err }; } finally { process.stdout.write = w; process.stderr.write = e; }
};

const home = process.env["HOME"];
const withHub = { HOME: home, LOKI_CONTROL_URL: "http://127.0.0.1:9" }, noHub = { HOME: home, LOKI_CONTROL: "0" };
const fig = (name: string, text: string, value: number | null = 0, note = ""): unknown => ({ name, text, value, note });
const six = [fig("Spent", "$1.00", 1)], page = { say: "s", six, cost_per_delivered: "$1.00" };
const account = { asked: fig("Asked", "3", 3), stands: [{ stand: "delivered", n: 2, rows: "r1" }, { stand: "running", n: 1, rows: "r2" }], came_back: fig("Came back", "Not measured", null) };
const at = (s: Said, first: string): number => s.out.indexOf(first);

const h = await said(DIR!, withHub, { ...page, account }), i = at(h, "Asked: 3");
leg("MW1 the Hub's account follows the six figures, as sent and in its order", h.code === 0 && i > at(h, "Spent: $1.00") && h.out.slice(i, i + 4).join("|") === "Asked: 3|  2 delivered|  1 running|Came back: Not measured", h);

const old = await said(DIR!, withHub, page);
leg("MW2 a Hub that sends no account prints none of the three and no error", old.code === 0 && old.err === "" && !old.out.some((l) => /^(Asked|Came back):/.test(l)), old);

const bare = await said(DIR!, withHub, { ...page, account: { asked: fig("Asked", "", null), stands: [], came_back: fig("Came back", "1", 1, "1 merge not read in full") } }), b = at(bare, "Asked: not measured");
leg("MW3 no stands print no lines, an empty text is not measured, and a note stays with its figure", bare.code === 0 && b >= 0 && bare.out.slice(b, b + 3).join("|") === "Asked: not measured|Came back: 1|  1 merge not read in full", bare);

for (const status of [401, 403]) {
  const no = await said(DIR!, withHub, undefined, status);
  leg(`MW4 a Hub that answers ${status} is said, and nothing is printed`, no.code === 1 && no.out.join("") === "" && no.err.startsWith(`loki metrics: the Hub answered ${status}`), no);
}

// one piece whose pull request nothing here has read
const one = join(DIR!, "one"), runs = join(one, ".loki/runs/r1");
mkdirSync(runs, { recursive: true });
writeFileSync(join(runs, "events.jsonl"), [{ type: "run.started", stage: null, data: {} }, { type: "run.completed", stage: null, data: { pr_url: "https://github.com/acme/api/pull/1", verdict: "VERIFIED" } }].map((x, n) => JSON.stringify({ v: 1, seq: n, run: "r1", ts: new Date().toISOString(), ...x })).join("\n") + "\n");
const l = await said(one, noHub), j = at(l, "Asked: 1"), k1 = (l.out[j + 1] ?? "").startsWith("  1 of those waiting") ? j + 2 : j + 1, stand = l.out[k1] ?? "";
leg("MW5 with no Hub one asked piece has one stand, and what came back is not measured", l.code === 0 && j >= 0 && stand.startsWith("  1 ") && STANDS.includes(stand.slice(4)) && (k1 === j + 2) === (stand === "  1 waiting on people") && l.out[k1 + 1] === "Came back: Not measured", l);

const empty = join(DIR!, "none");
mkdirSync(empty, { recursive: true });
const z = await said(empty, noHub), k = at(z, "Asked: Nothing recorded yet");
leg("MW6 with no Hub and no runs both say nothing is recorded, never 0", z.code === 0 && k >= 0 && z.out[k + 1] === "Came back: Nothing recorded yet", z);
