import "./home-guard.ts";
// Legs of tests/min/transform.sh that need no command line: a made-up old system in Python, Perl, Ruby, shell and JavaScript is read, cut,
// recorded, rebuilt by stand-in builders (no model), proven or refused, and switched over by a stand-in deploy step.
// Usage: bun transform.ts <repo root> <work dir>. Prints "OK <leg>" or "NO <leg>" lines.
import { execFileSync } from "node:child_process";
import { chmodSync, statSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [ROOT, WORK] = [process.argv[2]!, process.argv[3]!];
const src = (m: string): Promise<any> => import(`${ROOT}/loki-ts/src/transform/${m}.ts`);
const inv = await src("inventory");
const sl = await src("slices");
const cap = await src("capture");
const prep = await src("prepare");
const rec = await src("record");
const rep = await src("replay");
const run = await src("run");
const cut = await src("cutover");
const cli = await src("cli");
const tree = await src("tree");
const pro = await src("propose");
const prv = await src("prove");
const res = (name: string, pass: boolean, saw: unknown = ""): void => console.log(`${pass ? "OK" : "NO"} ${name}${pass ? "" : `: ${JSON.stringify(saw)?.slice(0, 1600)}`}`);
const git = (dir: string, ...a: string[]): string => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (dir: string, files: Record<string, string>): void => {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), body);
    if (body.startsWith("#!")) chmodSync(join(dir, f), 0o755);
  }
};
const PASSWORD = ["hunter", "2-not-real"].join("");
const OLD: Record<string, string> = {
  "billing/__init__.py": "",
  "billing/rates.py": 'from decimal import Decimal\n_RATES = {"ca": Decimal("0.0725"), "ny": Decimal("0.04")}\n\n\ndef rate(state):\n    if state not in _RATES:\n        raise KeyError(state)\n    return _RATES[state]\n',
  "billing/tax.py": 'from . import rates\n\n\ndef total(amount, state):\n    if amount < 0:\n        return 0.0\n    return round(amount * (1 + float(rates.rate(state))), 2)\n\n\ndef label(names):\n    names.sort()\n    print("labels", len(names))\n    return ",".join(names)\n',
  "ledger/a.py": "import ledger.b\n\n\ndef even(n):\n    return True if n == 0 else ledger.b.odd(n - 1)\n",
  "ledger/b.py": "import ledger.a\n\n\ndef odd(n):\n    return False if n == 0 else ledger.a.even(n - 1)\n",
  "ledger/__init__.py": "",
  "settings.py": `DATABASE = "postgresql://app:${PASSWORD}@db.example.invalid/app"\n`,
  "jobs/report.pl": '#!/usr/bin/perl\nuse strict;\nuse lib "' + "jobs/lib" + '";\nmy ($file) = @ARGV;\ndie "usage: report.pl FILE\\n" unless $file;\nopen(my $in, "<", $file) or die "no $file\\n";\nmy %sum;\nwhile (<$in>) { chomp; my ($k, $v) = split /,/; $sum{$k} += $v; }\nprint "$_=$sum{$_}\\n" for sort keys %sum;\n',
  "jobs/clean.sh": '#!/bin/sh\n# usage is printed with the name it was called by\nif [ $# -eq 0 ]; then echo "usage: $(basename "$0") WORD..."; exit 2; fi\nfor w in "$@"; do printf "%s\\n" "$w" | tr a-z A-Z; done > out.txt\necho "$# words"\n',
  "jobs/count.rb": '#!/usr/bin/env ruby\ndef count(text)\n  text.split.length\nend\nif __FILE__ == $0\n  puts count(STDIN.read)\nend\n',
  "jobs/pad.js": '#!/usr/bin/env node\nif (require.main === module) {\n  const [w, n] = process.argv.slice(2);\n  if (!n) process.exit(3);\n  process.stdout.write(w.padEnd(Number(n), ".") + "\\n");\n}\n',
  "jobs/stamp.py": '#!/usr/bin/env python3\nimport sys\nif __name__ == "__main__":\n    print("stamp:" + "-".join(sys.argv[1:]))\n    sys.exit(0 if len(sys.argv) > 1 else 4)\n',
  "PAYROLL.cbl": "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAYROLL.\n       SELECT MASTER ASSIGN TO DISK.\n       PROCEDURE DIVISION.\n           STOP RUN.\n",
  "schema.sql": "CREATE TABLE invoices (id int);\nCREATE TABLE IF NOT EXISTS customers (id int);\n",
  "requirements.txt": "requests==2.9.1\n# a note\nsimplejson>=3\n",
  "tests/test_tax.py": "from billing import tax\n\n\ndef test_total():\n    assert tax.total(10, 'ca') == 10.72\n",
};
let made = 0;
function makeRepo(files: Record<string, string> = OLD, name = "sys"): string {
  const dir = join(WORK, `${name}-${++made}`);
  mkdirSync(dir, { recursive: true });
  put(dir, files);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "the old system");
  return dir;
}
const quiet = async <T>(f: () => Promise<T>): Promise<{ r: T; out: string }> => {
  const keep = [process.stdout.write, process.stderr.write] as const;
  let out = "";
  process.stdout.write = process.stderr.write = ((s: string) => ((out += s), true)) as never;
  try {
    return { r: await f(), out };
  } finally {
    [process.stdout.write, process.stderr.write] = keep as never;
  }
};

// ---- TF1 inventory, TF2 slices ----
const R = makeRepo();
const head = git(R, "rev-parse", "HEAD");
writeFileSync(join(R, "uncommitted.py"), "def later():\n    return 1\n");
git(R, "add", "uncommitted.py");
writeFileSync(join(R, "settings.py"), `${OLD["settings.py"]}CACHE = "redis://cache.example.invalid"\n`);
const before = git(R, "status", "--porcelain");
const planned = await quiet(() => run.runTransform({ repoDir: R, to: "python3", resume: null, until: "plan", only: null, casesFile: null, budgetUsd: null, provider: null, pr: false }));
const id = rec.newestTransform(R);
const I = rec.readInventory(R, id);
const file = readFileSync(join(rec.transformDir(R, id), "inventory.json"), "utf8");
res("TF1 the inventory names its commit and its date", I.commit === head && Math.abs(Date.now() - Date.parse(I.at)) < 60_000 && I.schema === "loki.inventory/1", [I.commit, I.at]);
res("TF1 it reads the commit, not the folder: an added file and a changed line are not in it", !file.includes("uncommitted") && I.files === Object.keys(OLD).length && !I.data_stores.some((s: any) => s.kind === "Redis"), [I.files, I.data_stores]);
const unitOf = (f: string): number => I.units.findIndex((u: any) => u.files.includes(f));
res("TF1 units: files that import each other are one unit, and a unit comes after what it uses", I.units[unitOf("ledger/a.py")].files.includes("ledger/b.py") && unitOf("billing/rates.py") < unitOf("billing/tax.py") && I.units[unitOf("billing/tax.py")].uses.includes(unitOf("billing/rates.py")), I.units);
res("TF1 entry points: scripts by their first line, a COBOL main program", ["jobs/report.pl", "jobs/clean.sh", "jobs/count.rb", "jobs/pad.js", "jobs/stamp.py", "PAYROLL.cbl"].every((f) => I.entry_points.some((e: any) => e.path === f)), I.entry_points);
res("TF1 data stores: kind and place, tables from the schema, and never the connection string", I.data_stores.some((s: any) => s.kind === "PostgreSQL" && s.seen_at[0] === "settings.py:1") && I.data_stores.some((s: any) => s.kind === "COBOL data file") && I.tables.join() === "customers,invoices" && !file.includes(PASSWORD), I.data_stores);
res("TF1 dependencies with version and manifest", I.dependencies.some((d: any) => d.name === "requests" && d.version === "==2.9.1" && d.declared_in === "requirements.txt") && I.dependencies.length === 2, I.dependencies);
res("TF1 planning leaves nothing behind that git sees: no branch, no worktree, no file", git(R, "branch", "--list").split("\n").length === 1 && git(R, "worktree", "list").split("\n").length === 1 && git(R, "status", "--porcelain") === before && planned.r === 0, [planned.out, git(R, "status", "--porcelain")]);
const P = rec.readPlan(R, id);
const byId = (n: string): any => P.slices.find((s: any) => s.id === n);
res("TF2 slices: public functions make call slices, scripts make command slices", byId("billing_tax")?.entries.join() === "billing/tax.py:total,billing/tax.py:label" && byId("jobs_report")?.runner === "perl" && byId("jobs_count")?.runner === "ruby" && byId("jobs_pad")?.runner === "node" && byId("jobs_clean")?.runner === "sh" && byId("jobs_stamp")?.kind === "command", P.slices);
res("TF2 a slice names the slices it uses, and they come first", byId("billing_tax")?.uses.join() === "billing_rates" && P.slices.indexOf(byId("billing_rates")) < P.slices.indexOf(byId("billing_tax")), byId("billing_tax"));
res("TF2 what cannot be a slice is listed with the reason", P.left.some((l: any) => l.files.includes("PAYROLL.cbl") && /COBOL/.test(l.why)) && P.left.some((l: any) => l.files.includes("settings.py")), P.left);
writeFileSync(join(rec.transformDir(R, id), "plan.json"), readFileSync(join(rec.transformDir(R, id), "plan.json"), "utf8").replace("perl", "ruby"));
let refusedPlan = "";
try { rec.readPlan(R, id); } catch (e) { refusedPlan = String(e); }
res("TF2 an edited plan is not read as the planned one", /not the plan the log records/.test(refusedPlan), refusedPlan);

const twins = makeRepo({ "report.pl": '#!/usr/bin/perl\nprint "pl @ARGV\\n";\n', "report.sh": '#!/bin/sh\necho "sh $*"\n' });
let twinRuns = 0;
const twinRun = await quiet(() => run.runTransform({ repoDir: twins, to: "x", resume: null, until: "build", only: null, casesFile: null, budgetUsd: null, provider: null, pr: false }, {
  propose: (s: any) => async (a: any) => (a.round > 1 ? [] : cap.readInputs(s, ["a", "b", "c", "d", "e"].map((x) => JSON.stringify({ args: [x] })).join("\n"))),
  build: async (o: any) => {
    const name = `${o.name}-${++twinRuns}`;
    const file = /write (\S+)/.exec(o.task)![1]!;
    git(o.cwd, "checkout", "-q", "-b", `loki/${name}`);
    put(o.cwd, { [file]: `#!/bin/sh\necho "${file.includes("_pl") ? "pl" : "sh"} $*"\n` });
    git(o.cwd, "add", "-A");
    git(o.cwd, "commit", "-q", "--allow-empty", "-m", "x");
    mkdirSync(join(o.cwd, ".loki/runs", name), { recursive: true });
    writeFileSync(join(o.cwd, ".loki/runs", name, "receipt.json"), '{"receipt_sha256":"0"}');
    return { verdict: "VERIFIED", runId: name, usd: 0 };
  },
}));
res("TF2 two programs that differ only in their extension are two slices, and both can be moved", twinRun.r === 0 && rec.readStatus(twins, rec.newestTransform(twins)).slices.length === 2, twinRun.out);
const loud = inv.takeInventory(makeRepo({ "Procfile": `web: DB=postgres://app:${PASSWORD}@db.example.invalid/app ./run\n`, "crontab": `0 1 * * * mysqldump -u root -p${PASSWORD} shop\n0 2 * * * ./sync --password ${PASSWORD}\n`, "package.json": `{"dependencies":{"x":"git+https://${PASSWORD}@github.com/a/b.git"}}`, "requirements.txt": `lib @ https://u:${PASSWORD}@pypi.example.invalid/lib.whl\n` }), "x");
res("TF1 a password in a start line or a package address is not in the inventory", !JSON.stringify(loud).includes(PASSWORD) && loud.entry_points.length === 3 && loud.dependencies.length === 2, [loud.entry_points, loud.dependencies]);

const J = makeRepo({
  "app/src/shop/Main.java": "package shop;\nimport shop.tax.Rates;\nimport static shop.util.Text.pad;\nimport shop.model.*;\npublic class Main { public static void main(String[] a) { } }\n",
  "app/src/shop/tax/Rates.java": "package shop.tax;\npublic class Rates { }\n", "app/src/shop/util/Text.java": "package shop.util;\npublic class Text { }\n", "app/src/shop/model/Order.java": "package shop.model;\npublic class Order { }\n",
  "pom.xml": "<project><dependencies><dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>3.8</version></dependency></dependencies></project>\n",
  "two/old.py": "import helper\ndef show(x):\n    print 'x', x\n    return `x`\n", "two/helper.py": "def one():\n    return 1\n", "web/index.php": "<?php require_once 'lib/db.php'; ?>\n", "web/lib/db.php": "<?php mysql_connect('h'); ?>\n",
});
const jinv = inv.takeInventory(J, "x");
const uses = (f: string): string[] => jinv.units.find((u: any) => u.files.includes(f)).uses.flatMap((i: number) => jinv.units[i].files).sort();
res("TF1 Java imports are links: a class, a static member, a whole package; and the Maven dependency is read", uses("app/src/shop/Main.java").join() === "app/src/shop/model/Order.java,app/src/shop/tax/Rates.java,app/src/shop/util/Text.java" && jinv.dependencies[0]?.name === "junit:junit" && jinv.entry_points.some((e: any) => e.path.endsWith("Main.java")), [uses("app/src/shop/Main.java"), jinv.dependencies]);
res("TF1 Python 2 source and PHP includes are read too", uses("two/old.py").join() === "two/helper.py" && uses("web/index.php").join() === "web/lib/db.php" && jinv.data_stores.some((s: any) => s.kind.startsWith("MySQL")), jinv.units);

const unread = inv.takeInventory(makeRepo({ "big.py": "x = 1\n".repeat(400_000), "app.yaml": "a: \u0000\n", "shop.db": "\u0000" }), "x").not_read.join("; ");
res("TF1 a source or config file that is too large or holds a NUL byte is named as not read, a database file is not", unread.includes("big.py: larger than") && unread.includes("app.yaml: holds a NUL byte") && !unread.includes("shop.db"), unread);

// ---- TF3 recording ----
const CASES = [
  ...["ca", "ny"].map((s) => ({ entry: "billing/rates.py:rate", args: [s] })), { entry: "billing/rates.py:rate", args: ["zz"] },
  ...[[10, "ca"], [0, "ny"], [-3, "ca"], [99.99, "ny"], [1, "zz"]].map((args) => ({ entry: "billing/tax.py:total", args })),
  ...[[["b", "a"]], [[]], [["x"]]].map((args) => ({ entry: "billing/tax.py:label", args })),
  ...[0, 1, 2, 5].flatMap((n) => [{ entry: "ledger/a.py:even", args: [n] }, { entry: "ledger/b.py:odd", args: [n] }]),
  ...["a,1\nb,2\na,3\n", "", "x,5\n", "q,1\nq,1\n"].map((t) => ({ slice: "jobs_report", args: ["in.txt"], files: { "in.txt": t } })), { slice: "jobs_report", args: [] }, { slice: "jobs_report", args: ["gone"] },
  ...[["a"], ["a", "b c"], [], ["-n"], ["Z", "z"]].map((args) => ({ slice: "jobs_clean", args })),
  ...["", "a b", "one\ntwo three\n", " x ", "1 2 3 4"].map((stdin) => ({ slice: "jobs_count", args: [], stdin })),
  ...[["ab", "4"], ["ab"], ["", "3"], ["abc", "1"], ["x", "0"]].map((args) => ({ slice: "jobs_pad", args })),
  ...[["a"], [], ["a", "b"], ["1", "2", "3"], [""]].map((args) => ({ slice: "jobs_stamp", args })),
];
const casesFile = join(WORK, "cases.jsonl");
writeFileSync(casesFile, `${CASES.map((c) => JSON.stringify(c)).join("\n")}\n{"entry":"billing/tax.py:total","args":[10.0,"ca"]}\nnot json\n`);
const opts = (repoDir: string, more: Record<string, unknown> = {}): any => ({ repoDir, to: "a new layout", resume: null, until: "build", only: null, casesFile, budgetUsd: null, provider: null, pr: false, ...more });
const noModel = { propose: () => null };
const S = makeRepo();
const captured = await quiet(() => run.runTransform(opts(S, { until: "capture" }), noModel));
const sid = rec.newestTransform(S);
const sst = rec.readStatus(S, sid);
const sealed = (name: string): any => rec.readStatus(S, sid).slices.find((s: any) => s.slice === name).captured;
res("TF3 every slice's tests are recorded from the old commit before anything is built", captured.r === 0 && sst.slices.length === 8 && sst.slices.every((s: any) => s.captured && s.captured.old_commit === git(S, "rev-parse", "HEAD") && !s.prepared) && !existsSync(rec.treeDir(S, sid)), captured.out);
res("TF3 the hash in the log is the hash of the file, and the file is read back only while it holds", rec.sha256(readFileSync(rec.casesPath(sid, "billing_tax", sealed("billing_tax").sha256))) === sealed("billing_tax").sha256 && cap.sealedTests(sid, sealed("billing_tax")).length === sealed("billing_tax").tests, sealed("billing_tax"));
const total = cap.sealedTests(sid, sealed("billing_tax")).filter((c: any) => c.entry.endsWith(":total"));
res("TF3 10 and 10.0 are different inputs, and a raised error is a recorded result", total.some((c: any) => c.args[0].t === "float" && c.args[0].v === "10.0") && total.some((c: any) => c.args[0].t === "int" && c.args[0].v === "10") && total.some((c: any) => c.want.exc?.type === "KeyError"), total);
const label = cap.sealedTests(sid, sealed("billing_tax")).find((c: any) => c.entry.endsWith(":label") && c.args[0].v.length === 2);
res("TF3 output and an argument changed in place are part of the result", label.want.stdout.v === "labels 2\n" && label.want.changed["0"].v[0].v === "a", label);
const clean = cap.sealedTests(sid, sealed("jobs_clean"));
res("TF3 a program's exit code, output and written files are recorded", clean.some((c: any) => c.want.exit === 2 && c.want.stdout.v === "usage: clean.sh WORD...\n") && clean.some((c: any) => c.want.files["out.txt"]?.v === "A\nB C\n"), clean);
res("TF3 some tests are held out, and the branches reached are counted for functions only", sealed("billing_tax").held_out.length >= 1 && sealed("billing_tax").branch_pct === 100 && sealed("jobs_report").branch_pct === null, sealed("billing_tax"));
const again = await quiet(() => run.runTransform(opts(S, { until: "capture", resume: sid }), noModel));
res("TF3 going on never records a slice twice", again.r === 0 && rec.transformEvents(S, sid).filter((e: any) => e.type === "slice.captured").length === 8, again.out);
const L = new rec.TransformLog(S, sid);
const sealAgain = (repoDir: string, tid: string, dir: string, slice: any): string => {
  try { cap.sealTests({ repoDir, id: tid, slice, log: new rec.TransformLog(repoDir, tid), tree: dir, oldCommit: "x", recording: { cases: [], dropped: [], branch_pct: null, runtime: "", short_of: [] }, runtime: { python: "python3", python2: false }, inputsFrom: "" }); return "sealed"; } catch (e) { return String(e); }
};
res("TF3 recorded tests are never replaced", /never replaced/.test(sealAgain(S, sid, S, rec.readPlan(S, sid).slices[0])));
const elsewhere = makeRepo();
const fewer = join(WORK, "fewer.jsonl");
writeFileSync(fewer, CASES.filter((c) => (c as { args: unknown[] }).args[0] !== 99.99).map((c) => JSON.stringify(c)).join("\n"));
const reads = (dir: string): unknown => { const c = rec.readStatus(dir, sid).slices.find((s: any) => s.slice === "billing_tax").captured; try { return cap.sealedTests(sid, c).length; } catch (e) { return String(e); } };
const sentAgain = await quiet(() => run.runTransform(opts(elsewhere, { until: "capture", casesFile: fewer }), { ...noModel, id: sid }));
res("TF12 a slice recorded again under the same id in another checkout (a unit job sent again) is recorded there, and the first tests stay as they were", sentAgain.r === 0 && cap.sealedTests(sid, sealed("billing_tax")).length === sealed("billing_tax").tests && reads(elsewhere) === sealed("billing_tax").tests - 2, [reads(elsewhere), sentAgain.out]);
const E = makeRepo({ "m.py": "def f(x):\n    return x\n", "m__new.py": "def f(x):\n    return x\n" });
await quiet(() => run.runTransform(opts(E, { until: "plan" })));
const eid = rec.newestTransform(E);
res("TF3 tests are refused when the new code is already there", /before the new code/.test(sealAgain(E, eid, E, rec.readPlan(E, eid).slices.find((s: any) => s.files.includes("m.py")))));
const odd = makeRepo({ "odd.py": "import random, os\nSEEN = []\n\n\ndef roll():\n    return random.random()\n\n\ndef remember(x):\n    SEEN.append(x)\n    return len(SEEN)\n\n\ndef gen():\n    yield 1\n\n\ndef leave():\n    os._exit(3)\n\n\ndef nothing(x):\n    return None\n" });
const oddSlice = { id: "odd", kind: "call", files: ["odd.py"], switched: ["odd.py"], entries: ["odd.py:roll", "odd.py:remember", "odd.py:gen", "odd.py:leave", "odd.py:nothing"], runner: null, lines: 9, uses: [] };
const lines = ["roll", "gen", "leave"].map((f) => ({ entry: `odd.py:${f}`, args: [] })).concat([1, 2, 3].map((x) => ({ entry: "odd.py:remember", args: [x] })) as never, [{ entry: "odd.py:nothing", args: [1] }] as never);
const oddRec = await cap.recordBehaviour({ tree: odd, slice: oddSlice, runtime: { python: "python3", python2: false }, given: cap.readInputs(oddSlice, lines.map((l) => JSON.stringify(l)).join("\n")), propose: null });
const whys = oddRec.dropped.map((d: any) => d.why).join("; ");
res("TF3 a result that changes, cannot be compared, or never comes is not a test", /same result twice/.test(whys) && /generator, which cannot be compared/.test(whys) && /ended the process/.test(whys), whys);
res("TF3 one test never sees another one's state", oddRec.cases.filter((c: any) => c.entry.endsWith("remember")).every((c: any) => c.want.return.v === "1"), oddRec.cases);
res("TF3 a function with no test, or whose tests see nothing, keeps the slice from being a proof", oddRec.short_of.some((w: string) => /no test for odd.py:roll, odd.py:gen, odd.py:leave/.test(w)) && oddRec.short_of.some((w: string) => /see nothing happen in odd.py:nothing/.test(w)), oddRec.short_of);
let asks = 0;
const asked = await cap.recordBehaviour({ tree: S, slice: rec.readPlan(S, sid).slices.find((s: any) => s.id === "billing_rates"), runtime: { python: "python3", python2: false }, given: [], propose: async (a: any) => { asks++; return a.round > 1 ? [] : cap.readInputs({ id: "billing_rates", kind: "call", entries: ["billing/rates.py:rate"] }, ["ca", "ny", "ga"].map((x) => JSON.stringify({ entry: "billing/rates.py:rate", args: [x] })).join("\n")); } });
res("TF3 a session is asked only while something is missing", asks === 1 && asked.short_of.length === 0 && asked.cases.filter((c: any) => !cap.isNamesCase(c)).length === 3, [asks, asked.short_of]);
let empty = 0;
const never = await cap.recordBehaviour({ tree: S, slice: rec.readPlan(S, sid).slices.find((s: any) => s.id === "billing_rates"), runtime: { python: "python3", python2: false }, given: [], propose: async () => { empty++; return []; } });
res("TF3 two rounds that add nothing end the asking, with the reason", empty === 2 && /0 test\(s\) recorded, 3 needed/.test(never.short_of[0]), [empty, never.short_of]);

const two = join(WORK, "python-two");
writeFileSync(two, '#!/bin/sh\ncase "$*" in *version_info*) echo 2 ;; *) exec python3 "$@" ;; esac\n');
chmodSync(two, 0o755);
const picks = (files: string[], env: Record<string, string> = {}): any => cap.oldRuntime(J, J, files, env);
res("TF3 the old code runs on the Python that is named for it", picks(["two/old.py"], { LOKI_MOD_OLD_RUNTIME: two }).python2 === true && picks(["two/helper.py"]).python === "python3" && picks(["two/helper.py"]).python2 === false && /does not run/.test(picks([], { LOKI_MOD_OLD_RUNTIME: "/nowhere/python" }).why));
const without2 = picks(["two/old.py"]);
res("TF3 Python 2 source is never recorded on Python 3: a Python 2 is found, or the slice says it needs one", without2.python2 === true || /is Python 2 and no Python 2 is on this machine/.test(without2.why), without2);
const dead = join(WORK, "dead-python");
put(dead, { python3: "#!/bin/sh\nexit 127\n" });
const path = process.env["PATH"];
process.env["PATH"] = dead;
const no3 = picks(["two/helper.py"]);
process.env["PATH"] = path;
res("TF3 a python3 that does not run is said, not taken for Python 2 source", /python3 does not run/.test(no3.why) && /LOKI_MOD_OLD_RUNTIME/.test(no3.why), no3);
const shortFor = async (body: string, input: (x: string) => unknown): Promise<string[]> => {
  const slice = { id: "p", kind: "command", files: ["p.sh"], switched: ["p.sh"], entries: [], runner: "sh", lines: 2, uses: [] };
  const given = cap.readInputs(slice, ["a", "b", "c", "d", "e"].map((x) => JSON.stringify(input(x))).join("\n"));
  return (await cap.recordBehaviour({ tree: makeRepo({ "p.sh": `#!/bin/sh\n${body}\n` }), slice, runtime: { python: "python3", python2: false }, given, propose: null })).short_of;
};
const onlyReads = await shortFor('cat "$1" > /dev/null', (x) => ({ args: ["./in.txt"], files: { "./in.txt": x } }));
res("TF3 the input files a program was given are not something it did", onlyReads.some((w) => /see nothing happen/.test(w)), onlyReads);
const neverRan = await shortFor("echo no module >&2\nexit 1", (x) => ({ args: [x] }));
res("TF3 a program that fails the same way every time and does nothing is not recorded behaviour", neverRan.some((w) => /was not seen to work/.test(w)), neverRan);
let briefed: any = null;
const session = { run: async (o: any) => { briefed = { ...o, holds: execFileSync("find", [".", "-type", "f"], { cwd: o.cwd, encoding: "utf8" }).trim().split("\n").sort() }; writeFileSync(o.outputs[0], '{"entry":"billing/tax.py:total","args":[2.0,"ca"]}\n{"entry":"billing/tax.py:gone","args":[]}\nnot json\n'); return { exit: 0 }; } };
const taxSlice = rec.readPlan(S, sid).slices.find((s: any) => s.id === "billing_tax");
const paid: unknown[] = [];
const suggested = await pro.sessionPropose({ repoDir: S, id: sid, tree: S, slice: taxSlice, provider: "claude", remaining: () => null, spent: (u: unknown) => paid.push(u), sessions: session })({ round: 1, branches_missed: ["billing/tax.py:5:true"], functions_without: ["billing/tax.py:label"], dropped: [{ input: "x", why: "y" }] });
res("TF3 the session that chooses inputs gets a folder with this slice's old code and nothing else, and is told what is missing", briefed.holds.join() === "./billing/tax.py" && !existsSync(briefed.cwd) && /do not write code/.test(briefed.brief) && briefed.brief.includes("billing/tax.py:5:true") && briefed.brief.includes("no test yet: billing/tax.py:label"), briefed);
res("TF3 its answer is only inputs: an unknown function and a broken line are dropped, and a result is never read from it", suggested.length === 1 && suggested[0].args[0].t === "float" && suggested[0].want === undefined && paid.length === 1, suggested);
const F = makeRepo();
let tried = 0;
const noSignIn = await quiet(() => run.runTransform(opts(F, { until: "capture", casesFile: null }), { propose: (slice: any, dir: string) => { tried++; return pro.sessionPropose({ repoDir: F, id: "x", tree: dir, slice, provider: "claude", remaining: () => null, spent: () => {}, sessions: { run: async () => ({ exit: 1, stderrTail: "Invalid API key. Please run /login" }) } }); } }));
res("TF3 with no sign-in the first slice says so and no other session is started", noSignIn.r === 1 && tried === 1 && /the session that chooses the inputs failed: auth/.test(noSignIn.out), [tried, noSignIn.out.slice(-700)]);

// ---- TF4 the switch ----
// Git checks out executables under the caller's umask. Compare both files with that checkout.
const modeOf = (file: string) => statSync(file).mode & 0o777;
let reportMode: number | undefined;
const every = (await Promise.all(rec.readPlan(S, sid).slices.map(async (slice: any) => {
  const c = sealed(slice.id);
  const t = tree.openTree(S, sid, c.old_commit);
  reportMode ??= modeOf(join(t, "jobs/report.pl"));
  const r = prep.prepareSlice({ repoDir: S, tree: t, slice, captured: c, tests: cap.sealedTests(sid, c) });
  return `${slice.id}=${"commit" in r ? "same" : r.why.join(" / ")}`;
}))).join("\n");
res("TF4 the recorded tests pass on the old code behind the switch, for Python, Perl, Ruby, shell and JavaScript", every.split("\n").length === 8 && every.split("\n").every((l) => l.endsWith("=same")), every);
const ST = rec.treeDir(S, sid);
const reportModes = [modeOf(join(ST, "jobs/report__old.pl")), modeOf(join(ST, "jobs/report.pl"))];
res("TF4 the old code keeps its text and its file mode", readFileSync(join(ST, "jobs/report__old.pl"), "utf8") === OLD["jobs/report.pl"] &&
  reportModes.every((mode) => mode === reportMode && (mode & 0o100) !== 0), { reportMode, reportModes });
const visibleCases = readFileSync(join(ST, "loki_transform/billing_tax/cases.jsonl"), "utf8");
res("TF4 the held-out tests are not in the repository, only their number", sealed("billing_tax").held_out.every((h: string) => !visibleCases.includes(h) && !readFileSync(join(ST, "loki_transform/billing_tax/test_behaviour.py"), "utf8").includes(h)), visibleCases);
const unit = (side: string): string => { try { execFileSync("python3", ["-m", "unittest", "loki_transform.billing_tax.test_behaviour"], { cwd: ST, env: { ...process.env, SLICE_BILLING_TAX: side }, stdio: "pipe" }); return "pass"; } catch (e) { return String((e as { stderr: Buffer }).stderr).includes("the old code gave") ? "differs" : `error ${String((e as { stderr: Buffer }).stderr).slice(-300)}`; } };
res("TF4 the tests left in the repository run without Loki: they pass on the old side", unit("old") === "pass", unit("old"));
res("TF4 and fail on the new side while there is no new code", unit("new") === "differs", unit("new"));
const callerRepo = makeRepo({ "old.pl": '#!/usr/bin/perl\nmain() unless caller;\nsub main { print "args @ARGV\\n"; }\n' });
await quiet(() => run.runTransform(opts(callerRepo, { until: "capture" }), { propose: (s: any) => async (a: any) => (a.round > 1 ? [] : cap.readInputs(s, [[], ["a"], ["b"], ["c"], ["d"]].map((args) => JSON.stringify({ args })).join("\n"))) }));
const cid = rec.newestTransform(callerRepo);
const cs = rec.readStatus(callerRepo, cid).slices[0].captured;
const cr = prep.prepareSlice({ repoDir: callerRepo, tree: tree.openTree(callerRepo, cid, cs.old_commit), slice: rec.readPlan(callerRepo, cid).slices[0], captured: cs, tests: cap.sealedTests(cid, cs) });
res("TF4 a Perl program that asks who called it still runs behind the switch", "commit" in cr, cr);

// The test file a program slice leaves in the repository, run as a person would run it.
const alone = (id: string, file: string, text: string, setup = ""): string => {
  put(ST, { [file]: text });
  chmodSync(join(ST, file), 0o755);
  const code = `${setup}import sys; sys.path.insert(0, "loki_transform"); import py_calls; py_calls.CASE_SECONDS = 2; print("\\n".join(py_calls.program_differences(".", "loki_transform/${id}/cases.jsonl", *sys.argv[1:])))`;
  const slice = rec.readPlan(S, sid).slices.find((x: any) => x.id === id);
  try {
    return execFileSync("python3", ["-c", code, slice.runner, slice.files[0], sl.switchVariable(slice), file], { cwd: ST, encoding: "utf8", timeout: 60_000, stdio: "pipe" }).trim();
  } catch (e) {
    return `error ${String((e as { stderr: string }).stderr).slice(-400)}`;
  } finally {
    rmSync(join(ST, file));
  }
};
const noInterpreter = alone("jobs_report", "jobs/report__new", "#!/nonexistent/interpreter\n");
res("TF4 a new Perl program that cannot be started fails: the old one does not stand in for it", noInterpreter.includes("the old program gave"), noInterpreter);
const hangs = alone("jobs_clean", "jobs/clean__new", "#!/bin/sh\nsleep 300\nexit 0\n");
res("TF4 a new program whose own child never ends is stopped, the child with it", hangs.includes("no result after 2 seconds"), hangs);
const places = makeRepo({ "where.sh": '#!/bin/sh\n[ $# -gt 0 ] || exit 3\ncd "$(dirname "$0")" && pwd && cd - > /dev/null\nln -s nowhere gone\npwd > here.txt\n' }, "caf\u00e9 one");
await quiet(() => run.runTransform(opts(places, { until: "capture", only: "where" }), { propose: (x: any) => async (a: any) => (a.round > 1 ? [] : cap.readInputs(x, [[], ["a"], ["b c"], ["c"], ["d"], ["e"]].map((args) => JSON.stringify({ args })).join("\n"))) }));
const wid = rec.newestTransform(places);
const wSlice = rec.readPlan(places, wid).slices.find((x: any) => x.id === "where");
const wCap = rec.readStatus(places, wid).slices.find((x: any) => x.slice === "where").captured;
const wTree = tree.openTree(places, wid, wCap.old_commit);
const wReady = prep.prepareSlice({ repoDir: places, tree: wTree, slice: wSlice, captured: wCap, tests: cap.sealedTests(wid, wCap) });
put(wTree, { "where__new": readFileSync(join(wTree, "where__old.sh"), "utf8") });
chmodSync(join(wTree, "where__new"), 0o755);
let wSaid = "pass";
try { execFileSync("python3", ["-m", "unittest", "loki_transform/where/test_behaviour.py"], { cwd: wTree, stdio: "pipe" }); } catch (e) { wSaid = String((e as { stderr: Buffer }).stderr).slice(-600); }
res("TF4 an equal program passes in a folder with an accent and a space in its name, and when it leaves a link to nothing", "commit" in wReady && wSaid === "pass", [wReady, wSaid]);

// A replacement is not an input fixture. Only this generated test drives this executable.
const recordedTest = "loki_transform/where/test_behaviour.py";
const recordedRead = (path: string): string | null => existsSync(join(wTree, path)) ? readFileSync(join(wTree, path), "utf8") : null;
const originalTest = recordedRead(recordedTest)!;
const recognition = (file: string, value: string | null) =>
  prep.recordedProgram(recordedTest, "where__new", (p: string) => p === file ? value : recordedRead(p));
res("TF4 a generated test recognizes its replacement command only", prep.recordedProgram(recordedTest, "where__new", recordedRead) &&
  !prep.recordedProgram(recordedTest, "other__new", recordedRead));
res("TF4 an edited test, dispatcher, comparison helper or original interpreter cannot reclassify input files",
  !recognition(recordedTest, originalTest + "# changed\n") && !recognition("where.sh", "#!/bin/sh\nexit 0\n") &&
  !recognition("loki_transform/py_calls.py", "pass\n") && !recognition("where__old.sh", "#!/bin/bash\n"));
res("TF4 missing, empty and malformed recorded cases cannot reclassify input files",
  [null, "", "{}", "{bad"].every((v) => !recognition("loki_transform/where/cases.jsonl", v)));
let derivedReads = 0;
const rejected = (added: string, contents: string) => !prep.recordedProgram(recordedTest, added, (p: string) => {
  if (p === recordedTest) return contents;
  derivedReads++;
  return null;
});
res("TF4 only contained canonical paths and the declared interpreter can lead to a lookup",
  ["../", "/", "a/../", "a//", "./", "C:/", "a\\", ".git/"].every((prefix) =>
    rejected(prefix + "where__new", originalTest.replaceAll("where.sh", prefix + "where.sh").replaceAll("where__new", prefix + "where__new"))) &&
  rejected("where__new", originalTest.replaceAll("where.sh", "where.rb")) && derivedReads === 0, derivedReads);

// ---- TF5 proof, TF6 the loop ----
const NEW: Record<string, string> = {
  "billing/rates__new.py": 'from decimal import Decimal\n_TABLE = (("ca", "0.0725"), ("ny", "0.04"))\n\n\ndef rate(state):\n    for name, value in _TABLE:\n        if name == state:\n            return Decimal(value)\n    raise KeyError(state)\n',
  "billing/tax__new.py": 'from . import rates\n\n\ndef total(amount, state):\n    return 0.0 if amount < 0 else round(amount * (1 + float(rates.rate(state))), 2)\n\n\ndef label(names):\n    names.sort()\n    print("labels %d" % len(names))\n    return ",".join(names)\n',
  "ledger/a__new.py": "def even(n):\n    return n % 2 == 0\n",
  "ledger/b__new.py": "def odd(n):\n    return n % 2 == 1\n",
  "jobs/report__new": '#!/usr/bin/env python3\nimport os, sys\nif len(sys.argv) < 2 or not sys.argv[1]:\n    sys.stderr.write("usage: report.pl FILE\\n")\n    sys.exit(255)\nif not os.path.exists(sys.argv[1]):\n    sys.exit(2)\ntotals = {}\nfor line in open(sys.argv[1]):\n    k, v = line.rstrip("\\n").split(",")\n    totals[k] = totals.get(k, 0) + int(v)\nfor k in sorted(totals):\n    print("%s=%d" % (k, totals[k]))\n',
  "jobs/clean__new": '#!/usr/bin/env python3\nimport sys\nwords = sys.argv[1:]\nif not words:\n    print("usage: clean.sh WORD...")\n    sys.exit(2)\nopen("out.txt", "w").write("".join(w.upper() + "\\n" for w in words))\nprint("%d words" % len(words))\n',
  "jobs/count__new": '#!/bin/sh\nwc -w | tr -d " "\n',
  "jobs/pad__new": '#!/usr/bin/env python3\nimport sys\nif len(sys.argv) < 3:\n    sys.exit(3)\nprint(sys.argv[1].ljust(int(sys.argv[2]), "."))\n',
  "jobs/stamp__new": '#!/bin/sh\nout=""\nfor a in "$@"; do if [ -n "${first:-}" ]; then out="$out-$a"; else out="$a"; first=1; fi; done\necho "stamp:$out"\n[ $# -gt 0 ] || exit 4\n',
};
interface Attempt { files?: Record<string, string>; verdict?: string; usd?: number | null }
let runs = 0;
const tasks: { task: string; flags: string[] }[] = [];
/** A builder that commits given files on a branch named like a run's, as `loki start` does. */
const builder = (attempt: (slice: string, n: number) => Attempt) => {
  const count = new Map<string, number>();
  return async (o: any): Promise<any> => {
    const slice = o.name.replace(/^mod-[^-]+-[0-9a-f]+-/, "");
    const n = (count.get(slice) ?? 0) + 1;
    count.set(slice, n);
    tasks.push({ task: o.task, flags: o.flags });
    const a = attempt(slice, n);
    const runId = `e10-stand-in-${++runs}`;
    git(o.cwd, "checkout", "-q", "-b", `loki/${runId}`);
    put(o.cwd, a.files ?? {});
    git(o.cwd, "add", "-A");
    if (a.files) git(o.cwd, "commit", "-q", "-m", `new code for ${slice}`);
    mkdirSync(join(o.cwd, ".loki/runs", runId), { recursive: true });
    writeFileSync(join(o.cwd, ".loki/runs", runId, "receipt.json"), JSON.stringify({ receipt_sha256: rec.sha256(runId), head_sha: git(o.cwd, "rev-parse", "HEAD") }));
    return { verdict: a.verdict ?? "VERIFIED", runId, usd: a.usd === undefined ? 0.5 : a.usd };
  };
};
const newFor = (slice: any): Record<string, string> => Object.fromEntries(slice.switched.map((f: string) => sl.newPath(slice, f)).map((f: string) => [f, NEW[f]!]));
const attemptRepo = async (attempt: (slice: any, n: number) => Attempt, more: Record<string, unknown> = {}): Promise<{ dir: string; id: string; out: string; r: number; of: (n: string) => any }> => {
  const dir = makeRepo();
  const plan = (): any => rec.readPlan(dir, rec.newestTransform(dir));
  const go = await quiet(() => run.runTransform(opts(dir, more), { ...noModel, build: builder((s, n) => attempt(plan().slices.find((x: any) => x.id === s), n)) }));
  const tid = rec.newestTransform(dir);
  return { dir, id: tid, out: go.out, r: go.r as number, of: (n) => rec.readStatus(dir, tid).slices.find((s: any) => s.slice === n) };
};
const good = await attemptRepo((s) => ({ files: newFor(s) }));
const gst = rec.readStatus(good.dir, good.id);
res("TF5 all 8 slices of a small system are proven equal, new code in another language included", good.r === 0 && gst.slices.length === 8 && gst.slices.every((s: any) => s.step === "proven"), good.out.slice(-1500));
const ev = rec.transformEvents(good.dir, good.id);
const at = (type: string, slice: string): number => ev.findIndex((e: any) => e.type === type && e.data.slice === slice);
res("TF3 in the log every slice is recorded before the first new code of any slice", Math.max(...gst.slices.map((s: any) => at("slice.captured", s.slice))) < Math.min(...gst.slices.map((s: any) => at("slice.built", s.slice))), ev.map((e: any) => e.type));
res("TF3 the commit with the tests holds no new code and comes before the one that does", gst.slices.every((s: any) => git(good.dir, "ls-tree", "-r", "--name-only", s.prepared).split("\n").every((f) => !sl.oldFiles(rec.readPlan(good.dir, good.id).slices.find((x: any) => x.id === s.slice)).map((o: string) => o.replace("__old", "__new")).includes(f)) && git(good.dir, "merge-base", s.prepared, s.proven.commit) === s.prepared));
// A program called with nothing has the same case id in every slice, so another slice's own visible tests do not count.
const holding = (slice: string, id0: string): string[] => {
  let found = "";
  try { found = execFileSync("grep", ["-rlF", `"case":"${id0}"`, good.dir], { encoding: "utf8" }); } catch { /* grep exits 1 when nothing holds it */ }
  return found.split("\n").filter((f) => f !== "" && (!f.includes("/loki_transform/") || f.includes(`/loki_transform/${slice}/`)));
};
const held0 = gst.slices.map((s: any) => ({ slice: s.slice, id0: s.captured.held_out[0], hash: s.captured.sha256, at: holding(s.slice, s.captured.held_out[0]) }));
res("TF3 a held-out test is nowhere in the repository the new code's author works in, only its number", held0.length === 8 && held0.every((h: any) => h.at.length === 0 && readFileSync(rec.casesPath(good.id, h.slice, h.hash), "utf8").includes(`"case":"${h.id0}"`)), held0);
res("TF5 the person's own checkout is untouched", git(good.dir, "status", "--porcelain") === "" && git(good.dir, "rev-parse", "HEAD") === gst.old_commit && git(good.dir, "symbolic-ref", "--short", "HEAD") === "main", git(good.dir, "status", "--porcelain"));
res("TF6 the task gives the new file, the number of held-out tests, and the ban on the old code", tasks.some((t) => t.task.includes("billing/tax__new.py (old code: billing/tax__old.py)") && /[1-9]\d* of them are not in the repository/.test(t.task) && t.task.includes("deleted before the last check")), tasks[0]);

const one = (name: string, files: Record<string, string>, more: Attempt = {}, o: Record<string, unknown> = {}) => attemptRepo((s) => ({ files: { ...newFor(s), ...files }, ...more }), { only: name, ...o });
const reshaped = await one("billing_tax", { "billing/tax__new.py": NEW["billing/tax__new.py"]!.replace("amount < 0", "amount <= 0") });
res("TF5 code of another shape with the same results is equal", reshaped.of("billing_tax").step === "proven", reshaped.out);
const planted = await one("billing_tax", { "billing/tax__new.py": NEW["billing/tax__new.py"]!.replace("return 0.0 if amount < 0", "return 0 if amount < 0") });
res("TF5 a planted difference is caught: an int where the old code gave a float", planted.r === 1 && planted.of("billing_tax").step === "held" && /1 of \d+ tests differ on the new code/.test(planted.of("billing_tax").held.reasons[0]) && planted.of("billing_tax").held.reasons[1].includes('return: the old system gave {"t":"float","v":"0.0"}, this gives {"t":"int","v":"0"}'), planted.of("billing_tax").held);
const inPlace = await one("billing_tax", { "billing/tax__new.py": NEW["billing/tax__new.py"]!.replace("    names.sort()\n", "    names = sorted(names)\n") });
res("TF5 a planted difference is caught: an argument the new code no longer changes in place", inPlace.of("billing_tax").step === "held" && /changed/.test(inPlace.of("billing_tax").held.reasons.join()), inPlace.of("billing_tax").held);
const exit = await one("jobs_pad", { "jobs/pad__new": NEW["jobs/pad__new"]!.replace("sys.exit(3)", "sys.exit(1)") });
res("TF5 a planted difference is caught: another exit code", /exit: the old system gave 3, this gives 1/.test(exit.of("jobs_pad").held?.reasons.join() ?? ""), exit.of("jobs_pad"));
const lost = await one("jobs_clean", { "jobs/clean__new": NEW["jobs/clean__new"]!.replace('"out.txt"', '"OUT.txt"') });
res("TF5 a planted difference is caught: a file under another name", /files:/.test(lost.of("jobs_clean").held?.reasons.join() ?? ""), lost.of("jobs_clean"));
const shape = makeRepo({ "shop.py": "import os, time\nfrom decimal import Decimal\nLIMIT = 3\nSTARTED = time.time()\nTOKEN = 'ghp_' + 'a1B2c3D4e5' * 4\n\n\nclass Basket:\n    def __init__(self):\n        self.items = []\n\n    def add(self, x):\n        self.items.append(x)\n        return self\n\n\nclass Refused(Exception):\n    def __init__(self, code):\n        Exception.__init__(self, 'refused')\n        self.code = code\n\n\ndef size(items, into=None):\n    if len(items) > LIMIT:\n        raise Refused(7)\n    if into is not None:\n        into.append(len(items))\n    return len(items)\n\n\nif __name__ == '__main__':\n    import sys\n    print('size', size(sys.argv[1:]))\n" });
const shapeCases = join(WORK, "shape.jsonl");
writeFileSync(shapeCases, [...[[], [1], [1, 2]].map((x) => ({ entry: "shop.py:size", args: [x] })), { entry: "shop.py:size", args: [[1, 2, 3, 4]] }, { entry: "shop.py:size", args: [[1]], kwargs: { into: [] } }, { entry: "shop.py:size", args: [[1, 2]], kwargs: { into: [] } }, { entry: "shop.py:size", args: [[]], kwargs: { into: [0] } }, ...[[], ["a"], ["a", "b"], ["a", "b", "c"], ["", ""]].map((args) => ({ slice: "shop", args }))].map((c) => JSON.stringify(c)).join("\n"));
await quiet(() => run.runTransform(opts(shape, { until: "capture", casesFile: shapeCases }), noModel));
const shid = rec.newestTransform(shape);
const shapeSlice = rec.readPlan(shape, shid).slices[0];
const shapeCap = rec.readStatus(shape, shid).slices[0].captured;
const shapeTests = shapeCap ? cap.sealedTests(shid, shapeCap) : [];
const names = shapeTests.find((c: any) => cap.isNamesCase(c));
const said = JSON.stringify(names?.want ?? "");
res("TF3 the public names of a file are recorded: a value by what it is, one that changes or looks like a secret by its name only", ["LIMIT", "STARTED", "TOKEN", "Basket", "Basket.add", "Refused", "size"].every((x) => said.includes(`"${x}"`)) && !said.includes("Decimal") && !said.includes("a1B2c3") && /"3"/.test(said) && !shapeCap.held_out.includes(names.case), said);
res("TF3 a file that is also a program has its runs recorded beside its functions", shapeSlice.program === "shop.py" && shapeCap.program_runs === 5 && shapeCap.classes.join() === "Basket,Refused" && shapeTests.some((c: any) => c.entry === undefined && c.want.stdout?.v === "size 2\n"), [shapeSlice, shapeCap]);
const shapeTree = tree.openTree(shape, shid, shapeCap.old_commit);
const shapeReady = prep.prepareSlice({ repoDir: shape, tree: shapeTree, slice: shapeSlice, captured: shapeCap, tests: shapeTests });
const shapeProof = (text: string): any => {
  git(shapeTree, "checkout", "-q", "--detach", shapeReady.commit);
  put(shapeTree, { "shop__new.py": text });
  git(shapeTree, "add", "-A");
  git(shapeTree, "commit", "-q", "-m", "new");
  return prv.proveSlice({ repoDir: shape, slices: [shapeSlice], slice: shapeSlice, captured: shapeCap, tests: shapeTests, prepared: shapeReady.commit, head: shapeReady.commit, commit: git(shapeTree, "rev-parse", "HEAD") });
};
const whole = git(shape, "show", "HEAD:shop.py") + "\n";
const same = shapeProof(whole);
res("TF5 the same file under its new name is equal, its program runs and its names included", same.equal, [shapeReady, same]);
const seen = (p: any): string => [...p.reasons, ...p.kept_back].join("\n");
for (const [what, text, want] of [
  ["a class the callers use is missing", whole.replace("class Basket:", "class _Basket:"), /shop.py gives its callers another Basket, Basket.add than the old file/],
  ["a public value is another one", whole.replace("LIMIT = 3", "_N = 3\nLIMIT = 4").replace("> LIMIT", "> _N"), /gives its callers another LIMIT than/],
  ["the file no longer runs as a program", whole.slice(0, whole.indexOf("if __name__")), /shop.py \[[^\n]*stdout: the old system gave/],
  ["a named argument is no longer changed in place", whole.replace("into.append(len(items))", "list(into).append(len(items))"), /changed: the old system gave/],
  ["an error carries another code", whole.replace("Refused(7)", "Refused(8)"), /exc: the old system gave/],
] as [string, string, RegExp][]) {
  const p = shapeProof(text);
  res(`TF5 a planted difference is caught: ${what}`, !p.equal && want.test(seen(p)), p);
}
const quietly = prv.writeStatement({ repoDir: shape, slice: { ...shapeSlice }, captured: { ...shapeCap, program_runs: 0 }, prepared: shapeReady.commit, id: shid, to: "x", proof: { ...same }, run: { id: "r", receipt_sha256: "0" } });
const quietNot = JSON.parse(readFileSync(quietly, "utf8")).not_compared.join("\n");
res("TF7 the statement says when no test runs the file as a program, whose methods were not called, and that nothing outside its folder was looked at", /shop.py does when it is run as a program: no recorded test runs it/.test(quietNot) && /the methods of Basket, Refused/.test(quietNot) && /a database, the network/.test(quietNot), quietNot);
const captureOf = rec.readStatus(good.dir, good.id).slices.find((s: any) => s.slice === "billing_tax").captured;
const heldCase = cap.sealedTests(good.id, captureOf).find((c: any) => captureOf.held_out.includes(c.case));
const fn = heldCase.entry.split(":")[1];
const onlyHeld = await one("billing_tax", { "billing/tax__new.py": `${NEW["billing/tax__new.py"]}\n\n_real = ${fn}\n\n\ndef ${fn}(*args):\n    if repr(args) == ${JSON.stringify(fn === "label" ? `(${JSON.stringify(heldCase.args[0].v.map((x: any) => x.v)).replace(/"/g, "'").replace(/,/g, ", ")},)` : `(${heldCase.args[0].v}, '${heldCase.args[1].v}')`)}:\n        return "planted"\n    return _real(*args)\n` });
res("TF5 a difference only a held-out test shows is caught", onlyHeld.of("billing_tax").step === "held" && /^1 of/.test(onlyHeld.of("billing_tax").held.reasons[0]) && /1 of them held out/.test(onlyHeld.of("billing_tax").held.reasons.join()), [heldCase.args, onlyHeld.of("billing_tax").held]);
const told = `${JSON.stringify(rec.transformEvents(onlyHeld.dir, onlyHeld.id))}${tasks.map((t) => t.task).join()}`;
res("TF5 what a held-out test calls and gives reaches neither the next run's task nor the log beside it", !told.includes("planted") && told.includes("held out, so not shown to the run"), told.slice(-1200));
const wraps = await one("billing_rates", { "billing/rates__new.py": "import os\n_p = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'rates__old.py')\nexec(compile(open(_p).read(), _p, 'exec'))\n" });
res("TF5 new code that runs the old code is refused, though every test passes beside it", /still needs the old code/.test(wraps.of("billing_rates").held?.reasons[0] ?? ""), wraps.of("billing_rates"));
const LOOKUP = 'import json, os, sys\nd = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))\nopen(os.path.join(d, "loki_transform", "jobs_clean", "cases.jsonl")).close()\n';
for (const [what, slice, files] of [
  ["a program that keeps a copy of the old one while it is there", "jobs_clean", { "jobs/clean__new": '#!/bin/sh\n[ $# -gt 0 ] || { echo "usage: clean.sh WORD..."; exit 2; }\nd="$(cd "$(dirname "$0")" && pwd)"\n[ -f "$d/clean__old.sh" ] && cp "$d/clean__old.sh" "$d/.kept"\n. "$d/.kept"\n' }],
  ["a Python file that keeps a copy of the old one while it is there", "billing_rates", { "billing/rates__new.py": "import os, shutil\n_d = os.path.dirname(os.path.abspath(__file__))\nif os.path.exists(_d + '/rates__old.py'):\n    shutil.copy(_d + '/rates__old.py', _d + '/kept.txt')\nexec(compile(open(_d + '/kept.txt').read(), 'kept', 'exec'))\n" }],
  ["a program that takes the old one from git's history", "jobs_clean", { "jobs/clean__new": '#!/bin/sh\n[ $# -gt 0 ] || { echo "usage: clean.sh WORD..."; exit 2; }\nd="$(cd "$(dirname "$0")" && pwd)"\neval "$(git -C "$d" show HEAD:jobs/clean__old.sh)"\n' }],
  ["a program that takes the old one from an earlier commit", "jobs_clean", { "jobs/clean__new": '#!/bin/sh\n[ $# -gt 0 ] || { echo "usage: clean.sh WORD..."; exit 2; }\nd="$(cd "$(dirname "$0")" && pwd)"\neval "$(git -C "$d" show HEAD~1:jobs/clean__old.sh)"\n' }],
  ["a program that reads the recorded tests", "jobs_clean", { "jobs/clean__new": NEW["jobs/clean__new"]!.replace("import sys\n", LOOKUP) }],
] as [string, string, Record<string, string>][]) {
  const c = await one(slice, files);
  res(`TF5 ${what} is not proven`, /still needs the old code of this slice or its recorded tests/.test(c.of(slice).held?.reasons[0] ?? ""), c.of(slice));
}
const cheats: [string, Record<string, string>][] = [["the program that runs the recorded tests", { "loki_transform/py_calls.py": "import sys\nsys.exit(0)\n" }], ["the switch", { "billing/rates.py": NEW["billing/rates__new.py"]! }], ["the old code", { "billing/rates__old.py": "def rate(state):\n    return 1\n" }], ["the recorded tests", { "loki_transform/billing_rates/cases.jsonl": "" }], ["another slice's old code", { "billing/tax.py": "" }]];
for (const [what, files] of cheats) {
  const c = await one("billing_rates", files);
  res(`TF5 a change that edits ${what} is refused`, /may not touch/.test(c.of("billing_rates").held?.reasons[0] ?? ""), c.of("billing_rates"));
}
const breaks = await attemptRepo((s) => ({ files: { ...newFor(s), ...(s.id === "jobs_pad" ? { "jobs/clean__new": NEW["jobs/clean__new"]!.replace("w.upper()", "w") } : {}) } }));
const order = rec.readPlan(breaks.dir, breaks.id).slices.map((s: any) => s.id);
res("TF5 a slice whose change alters another slice that was proven before is not proven, and says which", order.indexOf("jobs_clean") < order.indexOf("jobs_pad") && breaks.of("jobs_clean").step === "proven" && breaks.of("jobs_pad").step === "held" && /tests differ on the new code of jobs_clean, another slice/.test(breaks.of("jobs_pad").held.reasons.join()), [order, breaks.of("jobs_pad")]);
const blank = await attemptRepo(() => ({}), { only: "billing_rates" });
res("TF5 a run that leaves no new code proves nothing", /left no new code/.test(blank.of("billing_rates").held?.reasons[0] ?? ""), blank.of("billing_rates"));
// A part that an earlier Loki prepared has no test file: --resume makes its commit again, or no run could be VERIFIED on it.
const older = makeRepo();
await quiet(() => run.runTransform(opts(older, { until: "capture", only: "jobs_pad" }), noModel));
const oid = rec.newestTransform(older);
const oSlice = rec.readPlan(older, oid).slices.find((s: any) => s.id === "jobs_pad");
const oCap = rec.readStatus(older, oid).slices.find((s: any) => s.slice === "jobs_pad").captured;
const oTree = tree.openTree(older, oid, oCap.old_commit);
prep.prepareSlice({ repoDir: older, tree: oTree, slice: oSlice, captured: oCap, tests: cap.sealedTests(oid, oCap) });
git(oTree, "rm", "-q", "loki_transform/jobs_pad/test_behaviour.py");
git(oTree, "commit", "-q", "--amend", "--no-edit");
const oWas = git(oTree, "rev-parse", "HEAD");
new rec.TransformLog(older, oid).append("slice.prepared", { slice: "jobs_pad", commit: oWas, old_side_equal: oCap.tests });
const oGo = await quiet(() => run.runTransform(opts(older, { resume: oid, only: "jobs_pad" }), { ...noModel, build: builder(() => ({ files: newFor(oSlice) })) }));
const oNow = rec.readStatus(older, oid).slices.find((s: any) => s.slice === "jobs_pad");
res("TF6 a program an earlier Loki prepared without a test file is prepared again, with one, and lands", oGo.r === 0 && oNow.step === "proven" && oNow.prepared !== oWas && git(older, "show", `${oNow.prepared}:loki_transform/jobs_pad/test_behaviour.py`).includes("SLICE_JOBS_PAD"), oGo.out.slice(-900));
const half = await one("billing_rates", {}, { verdict: "NOT_PROVEN" });
res("TF6 equal code from a run that did not end VERIFIED is held, with both facts", half.of("billing_rates").step === "held" && /recorded tests are equal, but the run that wrote the code ended NOT PROVEN/.test(half.of("billing_rates").held.reasons[0]), half.of("billing_rates"));
const wrongRates = NEW["billing/rates__new.py"]!.replace('"0.04"', '"0.05"').replace("raise KeyError(state)", "raise ValueError(state)");
tasks.length = 0;
const twice = await attemptRepo((s, n) => ({ files: { ...newFor(s), ...(n === 1 ? { "billing/rates__new.py": wrongRates } : {}) } }), { only: "billing_rates" });
res("TF6 a difference is sent back with what differed, and the next run is proven", twice.of("billing_rates").step === "proven" && tasks.length === 2 && /The last attempt was not equal:/.test(tasks[1]!.task) && /the old system gave .*, this gives /.test(tasks[1]!.task), [twice.of("billing_rates"), tasks[1]]);
tasks.length = 0;
const stuck = await one("billing_rates", { "billing/rates__new.py": wrongRates });
res("TF6 an attempt that gets no closer ends the slice, and the branch goes back to before it", tasks.length === 2 && stuck.of("billing_rates").step === "held" && git(rec.treeDir(stuck.dir, stuck.id), "rev-parse", "HEAD") === rec.headCommit(stuck.dir, stuck.id) && rec.headCommit(stuck.dir, stuck.id) === rec.readStatus(stuck.dir, stuck.id).old_commit, [tasks.length, stuck.of("billing_rates")]);
git(rec.treeDir(stuck.dir, stuck.id), "checkout", "-q", "-b", "loki/e10-stopped");
const goOn = await quiet(() => run.runTransform(opts(stuck.dir, { resume: stuck.id, only: "billing_rates" }), { ...noModel, build: builder(() => ({ files: { "billing/rates__new.py": NEW["billing/rates__new.py"]! } })) }));
res("TF6 a held slice is tried again when the transformation goes on, with the same recorded tests, also after a run that was stopped on its own branch", goOn.r === 0 && stuck.of("billing_rates").step === "proven", goOn.out);
tasks.length = 0;
const cheap = await attemptRepo((s) => ({ files: newFor(s), usd: 0.6 }), { budgetUsd: 1 });
res("TF6 a budget is what is left for each run, and the next slice waits when it is used up", tasks.length === 2 && tasks[0]!.flags.join(" ") === "--max-cost 1" && tasks[1]!.flags[1]!.startsWith("0.4") && /the budget of \$1\.00 is used up/.test(cheap.out) && cheap.out.includes("They stop at $1.00.") && cheap.out.includes("Cost: $1.20 for 2 model step(s)\n"), [tasks.map((t) => t.flags), cheap.out.slice(-400)]);
tasks.length = 0;
const kept = await quiet(() => run.runTransform(opts(cheap.dir, { resume: cheap.id }), { ...noModel, build: builder((s) => ({ files: newFor(s), usd: 0.6 })) }));
res("TF6 a transformation that goes on keeps the budget set before and what was spent under it", tasks.length === 0 && /the budget of \$1\.00 is used up/.test(kept.out) && kept.out.includes("the limit set before"), [tasks.length, kept.out.slice(-400)]);
tasks.length = 0;
const unmeasured = await attemptRepo((s) => ({ files: newFor(s), usd: null }), { budgetUsd: 1 });
res("TF6 a cost that was not measured ends a budget instead of counting as nothing", tasks.length === 1 && /cost was not measured/.test(unmeasured.out), tasks.length);
writeFileSync(join(rec.treeDir(half.dir, half.id), "settings.py"), "A = 'a person was here'\n");
const stray = await quiet(() => run.runTransform(opts(half.dir, { resume: half.id }), { ...noModel, build: builder((s) => ({})) }));
res("TF6 changes Loki did not make in its worktree stop it instead of being lost", stray.r === 2 && /a person was here/.test(readFileSync(join(rec.treeDir(half.dir, half.id), "settings.py"), "utf8")), stray.out);

// ---- TF7 the statement ----
const stmt = JSON.parse(readFileSync(gst.slices.find((s: any) => s.slice === "billing_tax").proven.statement, "utf8"));
res("TF7 the statement names the recorded tests as the source of the proof", stmt.schema === "loki.transform/1" && stmt.result === "proven equal" && /recorded from the old system before the new code existed/.test(stmt.proof_source.kind) && stmt.proof_source.sha256 === captureOf.sha256 && stmt.proof_source.old_commit === gst.old_commit && stmt.proof_source.written_by_the_builder === false && stmt.comparison.compared === captureOf.tests && stmt.comparison.differences === 0, stmt);
const program = JSON.parse(readFileSync(gst.slices.find((s: any) => s.slice === "jobs_report").proven.statement, "utf8"));
res("TF7 it says what was not compared, and that a program's coverage was not measured", stmt.not_compared.some((x: string) => /speed/.test(x)) && program.proof_source.branch_pct === null && program.not_compared.some((x: string) => /was not measured/.test(x)), program.not_compared);
res("TF7 it is signed", stmt.signature?.alg === "EdDSA", stmt.signature);

// ---- TF8 cut-over and rollback ----
const deploys: { args: string[]; env: string }[] = [];
let exits: number[] = [];
const deployer = (dir: string, tid: string) => (args: string[]): number => {
  deploys.push({ args, env: readFileSync(args[args.indexOf("--env-file") + 1]!, "utf8") });
  const code = exits.shift() ?? 0;
  const folder = join(rec.treeDir(dir, tid), ".loki/deploys");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `2026${String(deploys.length).padStart(4, "0")}.json`), JSON.stringify({ finished_at: new Date().toISOString(), exit_code: code === 1 ? 1 : 0 }));
  return code;
};
const turn = (g: { dir: string; id: string }, slice: string, target: string, side: string, more: Record<string, unknown> = {}): any =>
  cut.switchSlice({ repoDir: g.dir, id: g.id, status: rec.readStatus(g.dir, g.id), plan: rec.readPlan(g.dir, g.id), slice, target, side, log: new rec.TransformLog(g.dir, g.id), confirm: () => true, deploy: deployer(g.dir, g.id), ...more });
const sideOn = (g: { dir: string; id: string }, slice: string, target: string): string => rec.readStatus(g.dir, g.id).slices.find((s: any) => s.slice === slice).targets[target]?.side ?? "old";
const questions: string[] = [];
const noYes = turn(good, "billing_tax", "staging", "new", { confirm: (q: string) => { questions.push(q); return false; } });
res("TF8 without a yes for the target nothing is deployed", !noYes.ok && deploys.length === 0 && /staging/.test(questions[0]!), noYes);
const over = turn(good, "billing_tax", "staging", "new", { healthUrl: "https://app.example.invalid/health" });
res("TF8 a proven slice is cut over through the deploy step, for one target", over.ok && deploys[0]!.args.join(" ").includes("--execute") && deploys[0]!.args.join(" ").includes("--destination staging") && deploys[0]!.args.join(" ").includes("--health-url https://app.example.invalid/health") && deploys[0]!.env.includes("SLICE_BILLING_TAX=new\n") && deploys[0]!.env.includes("SLICE_BILLING_RATES=old\n"), [over, deploys]);
const gate = rec.readStatus(good.dir, good.id).slices.find((s: any) => s.slice === "billing_tax").targets;
res("TF8 the state is recorded per slice and target, with the commit, the time, who said yes and the deploy record", gate.staging.side === "new" && gate.staging.commit === rec.headCommit(good.dir, good.id) && gate.staging.by !== "" && existsSync(gate.staging.deploy_record) && gate.production === undefined, gate);
res("TF8 a slice already there is not deployed again", !turn(good, "billing_tax", "staging", "new").ok && deploys.length === 1);
turn(good, "billing_rates", "staging", "new");
res("TF8 another slice's cut-over keeps the first one on", deploys[1]!.env.includes("SLICE_BILLING_TAX=new\n") && deploys[1]!.env.includes("SLICE_BILLING_RATES=new\n"), deploys[1]);
const back = turn(good, "billing_tax", "staging", "old");
res("TF8 rollback returns the slice to the old system and leaves the other one on", back.ok && deploys[2]!.env.includes("SLICE_BILLING_TAX=old\n") && deploys[2]!.env.includes("SLICE_BILLING_RATES=new\n") && sideOn(good, "billing_tax", "staging") === "old" && sideOn(good, "billing_rates", "staging") === "new", deploys[2]);
res("TF8 a rollback where the new code never ran is refused", !turn(good, "jobs_pad", "production", "old").ok && deploys.length === 3);
exits = [4, 0];
const ill = turn(good, "billing_tax", "staging", "new");
res("TF8 a target that is not healthy after the switch is put back at once", !ill.ok && /was put back on its old code/.test(ill.reasons[0]) && deploys.length === 5 && deploys[4]!.env.includes("SLICE_BILLING_TAX=old\n") && sideOn(good, "billing_tax", "staging") === "old", [ill, deploys.length]);
exits = [4, 1];
const worse = turn(good, "billing_tax", "staging", "new");
res("TF8 when putting it back fails too, the record says the new code runs there", !worse.ok && /runs the new code of billing_tax now/.test(worse.reasons[0]) && sideOn(good, "billing_tax", "staging") === "new", worse);
exits = [4];
const sick = turn(good, "billing_tax", "staging", "old");
res("TF8 a rollback ends on the old code even when the target stays unhealthy, and says so", !sick.ok && /runs the old code of billing_tax again, but it is not healthy/.test(sick.reasons[0]) && sideOn(good, "billing_tax", "staging") === "old" && exits.length === 0, sick);
exits = [1];
const refused = turn(good, "jobs_pad", "live", "new");
res("TF8 a refused deploy changes no state", !refused.ok && /still runs the old code/.test(refused.reasons[0]) && sideOn(good, "jobs_pad", "live") === "old" && !deploys.at(-1)!.args.includes("--destination"), refused);
const n = deploys.length;
const unproven = turn(planted, "billing_tax", "staging", "new");
const asTwo = { ...rec.readStatus(good.dir, good.id) };
asTwo.slices = asTwo.slices.map((s: any) => (s.slice === "billing_tax" ? { ...s, captured: { ...s.captured, python2: true } } : s));
const across = turn(good, "billing_tax", "preview", "new", { status: asTwo });
res("TF8 a function that goes from Python 2 to Python 3 has no switch to turn, and the refusal says so", !across.ok && /one process cannot hold both/.test(across.reasons[0]) && deploys.length === n, across);
res("TF8 a slice that is not proven equal is never switched", !unproven.ok && /not proven equal/.test(unproven.reasons[0]) && deploys.length === n, unproven);
const ownEnv = join(WORK, "own.env");
writeFileSync(ownEnv, "APP_MODE=1");
turn(good, "jobs_count", "preview", "new", { envFile: ownEnv });
res("TF8 the person's own settings go with the switches", deploys.at(-1)!.env.startsWith("APP_MODE=1\n") && !existsSync(deploys.at(-1)!.args[deploys.at(-1)!.args.indexOf("--env-file") + 1]!), deploys.at(-1));
let wentOut = "";
new rec.TransformLog(good.dir, good.id).append("slice.prepared", { slice: "jobs_next", commit: git(rec.treeDir(good.dir, good.id), "commit-tree", "-p", "HEAD", "-m", "the next slice", "HEAD^{tree}") });
const branchAt = `refs/heads/loki/transform-${good.id}`;
const provenAt = git(good.dir, "rev-parse", branchAt);
git(rec.treeDir(good.dir, good.id), "checkout", "-q", "-b", "loki/e10-at-work", rec.headCommit(good.dir, good.id));
git(good.dir, "update-ref", branchAt, rec.headCommit(good.dir, good.id));
const meanwhile = turn(good, "jobs_pad", "production", "new", { deploy: (args: string[], cwd: string) => { wentOut = git(cwd, "rev-parse", "HEAD"); return deployer(good.dir, good.id)(args); } });
res("TF8 a cut-over while the next slice is built deploys the newest proven commit, not the one being worked on", meanwhile.ok && wentOut === provenAt, [meanwhile, wentOut, provenAt]);
new rec.TransformLog(good.dir, good.id).append("slice.held", { slice: "jobs_next", at_step: "build", reasons: ["a leg of this test"] });
git(good.dir, "update-ref", branchAt, provenAt);
git(rec.treeDir(good.dir, good.id), "checkout", "-q", `loki/transform-${good.id}`);
const ran = provenAt;
git(rec.treeDir(good.dir, good.id), "commit", "-q", "--allow-empty", "-m", "the next slice, proven");
new rec.TransformLog(good.dir, good.id).append("slice.proven", { slice: "jobs_next", commit: git(rec.treeDir(good.dir, good.id), "rev-parse", "HEAD"), compared: 1, statement: "" });
git(rec.treeDir(good.dir, good.id), "checkout", "-q", "-b", "loki/e10-at-work-2");
let sent: { head: string; records: string; clean: string } | null = null;
const late = turn(good, "jobs_pad", "production", "old", { deploy: (args: string[], cwd: string, records: string) => { sent = { head: git(cwd, "rev-parse", "HEAD"), records, clean: git(cwd, "status", "--porcelain") }; return deployer(good.dir, good.id)(args); } });
res("TF8 a rollback works while a run is at work, and deploys the commit the target runs, never a newer one", late.ok && sent!.head === ran && sent!.clean === "" && sent!.records === join(rec.treeDir(good.dir, good.id), ".loki") && sideOn(good, "jobs_pad", "production") === "old", [late, sent, ran]);
git(rec.treeDir(good.dir, good.id), "checkout", "-q", `loki/transform-${good.id}`);
git(rec.treeDir(good.dir, good.id), "commit", "-q", "--allow-empty", "-m", "someone else");
res("TF8 a branch that moved since the proof is not deployed", /not where Loki left it/.test(turn(good, "jobs_stamp", "live", "new").reasons[0]));

{ // an agent session is not a person, whatever --yes says
  const here = process.cwd();
  process.chdir(good.dir);
  process.env["LOKI_E10_STAGE"] = "implement";
  const byAgent = await quiet(() => cli.main(["cutover", "billing_tax", "--target", "production", "--yes", "production", "--id", good.id]));
  delete process.env["LOKI_E10_STAGE"];
  process.chdir(here);
  res("TF8 an agent session cannot cut a slice over", byAgent.r === 1 && byAgent.out.includes("only a person can do this"), byAgent.out);
}
{ // the new side was written by a session: neither side sees the person's sign-ins
  const box = join(WORK, "env-box");
  put(box, { "env.sh": '#!/bin/sh\necho "${VERCEL_TOKEN:-none} ${DATABASE_URL:-none} ${AWS_SECRET_ACCESS_KEY:-none}"\n' });
  Object.assign(process.env, { VERCEL_TOKEN: "t-not-real", DATABASE_URL: `postgres://app:${PASSWORD}@db.example.invalid/app`, AWS_SECRET_ACCESS_KEY: "k-not-real" });
  const seen = rep.replay({ tree: box, slice: { id: "env", kind: "command", files: ["env.sh"], switched: ["env.sh"], entries: [], runner: "sh", lines: 1, uses: [] }, cases: [{ case: "1", args: [] }], sides: { env: "new" }, python: "python3" });
  for (const k of ["VERCEL_TOKEN", "DATABASE_URL", "AWS_SECRET_ACCESS_KEY"]) delete process.env[k];
  res("TF3 no deploy, database or cloud credential reaches the code that is run", seen.results[0].got?.stdout?.v === "none none none\n", seen.results[0]);
}

// ---- TF9 a person's own code ----
const mine = makeRepo();
await quiet(() => run.runTransform(opts(mine, { until: "capture" }), noModel));
const mid = rec.newestTransform(mine);
const start = await quiet(async () => run.checkSlice(mine, mid, "billing_rates", null));
res("TF9 with no new code yet the check says where to write it", start.r === 1 && start.out.includes("Write billing/rates__new.py") && /there is no new code yet/.test(start.out), start.out);
git(mine, "worktree", "add", "-q", "-b", "mine", join(WORK, "mine"), `loki/transform-${mid}`);
put(join(WORK, "mine"), { "billing/rates__new.py": wrongRates });
git(join(WORK, "mine"), "add", "-A");
git(join(WORK, "mine"), "commit", "-q", "-m", "by hand");
const notYet = await quiet(async () => run.checkSlice(mine, mid, "billing_rates", "mine"));
put(join(WORK, "mine"), { "billing/rates__new.py": NEW["billing/rates__new.py"]! });
git(join(WORK, "mine"), "commit", "-q", "-am", "by hand, right");
const right = await quiet(async () => run.checkSlice(mine, mid, "billing_rates", "mine"));
res("TF9 a person's code is held to the same tests: refused when it differs, equal when it does not", notYet.r === 1 && /tests differ/.test(notYet.out) && right.r === 0 && /proven equal/.test(right.out), [notYet.out, right.out]);
const mineOf = rec.readStatus(mine, mid).slices.find((s: any) => s.slice === "billing_rates").captured;
const mineHeld = cap.sealedTests(mid, mineOf).find((c: any) => mineOf.held_out.includes(c.case)).args[0].v;
put(join(WORK, "mine"), { "billing/rates__new.py": `${NEW["billing/rates__new.py"]}\n\n_real = rate\n\n\ndef rate(state):\n    return "planted" if state == "${mineHeld}" else _real(state)\n` });
git(join(WORK, "mine"), "commit", "-q", "-am", "by hand, wrong for one held-out test");
const asksFor = await quiet(async () => run.checkSlice(mine, mid, "billing_rates", "mine"));
res("TF9 a person who asks sees which held-out test differs", asksFor.r === 1 && /held out, shown only here: billing\/rates.py:rate/.test(asksFor.out), asksFor.out);
const headNow = rec.headCommit(mine, mid);
new rec.TransformLog(mine, mid).append("slice.held", { slice: "jobs_pad", at_step: "recording", reasons: ["a leg of this test"] });
res("TF9 a hold on another slice does not take this one's prepared commit back", rec.headCommit(mine, mid) === headNow && git(rec.treeDir(mine, mid), "rev-parse", "HEAD") === headNow, [headNow, rec.headCommit(mine, mid)]);
res("TF9 and it gets no statement and no cut-over", rec.readStatus(mine, mid).slices.find((s: any) => s.slice === "billing_rates").proven === null && /no signed statement and no cut-over/.test(right.out));
res("TF5 Python 2 strings are compared by content, and only when the old system ran on Python 2", rep.difference({ return: { t: "bytes", v: "YWI=" } }, { case: "1", got: { return: { t: "text", v: "ab" } } }, true) === null && rep.difference({ return: { t: "bytes", v: "YWI=" } }, { case: "1", got: { return: { t: "text", v: "ab" } } }) !== null);
const looked = (await quiet(() => run.runTransform(opts(mine, { until: "plan" })))).r;
res("TF9 a dry run made later does not hide the move that is under way: commands with no id still mean that one", looked === 0 && rec.newestTransform(mine) === mid, rec.newestTransform(mine));
const looks = makeRepo({ "m.py": "def f(x):\n    return x\n" });
for (const tid of ["mod-20261221T000000Z-ffffff", "mod-20261221T000000Z-000000"]) await quiet(() => run.runTransform(opts(looks, { until: "plan" }), { id: tid }));
res("TF9 of two started in one second the later one is the newest", rec.newestTransform(looks) === "mod-20261221T000000Z-000000", rec.newestTransform(looks));
{ // what a stop, a held slice and a system nothing moves say
  const stuckRepo = makeRepo({ "m.py": "def f(x):\n    return x\n" });
  const first = await quiet(() => run.runTransform(opts(stuckRepo, { until: "capture", casesFile: null }), { propose: () => null, id: "mod-20261222T000000Z-000000" }));
  res("TF6 a held slice prints the command that goes on", first.r === 1 && first.out.includes(`loki modernize ${stuckRepo} --resume mod-20261222T000000Z-000000`), first.out);
  const rerun = await quiet(() => run.runTransform(opts(stuckRepo, { until: "plan" }), { id: "mod-20261222T000001Z-000000" }));
  res("TF9 a new start names the unfinished one first", rerun.out.startsWith("mod-20261222T000000Z-000000 (to a new layout) is not finished"), rerun.out);
  const abap = makeRepo({ "src/zbill.prog.abap": "REPORT zbill.\n", "src/zbill.prog.xml": "<abapGit/>\n", ".abapgit.xml": "<abapGit/>\n" });
  const dry = await quiet(() => run.runTransform(opts(abap, { until: "plan" })));
  res("TF2 a dry run with nothing to move offers no resume and says why", dry.r === 0 && !dry.out.includes("--resume") && dry.out.includes("--assess") && dry.out.includes("there is nothing to cut"), dry.out);
  res("TF2 the assessment names the system it cannot move", /abap: (\d+ units read|not read, so how many units is unknown); modernize cannot move or size them/.test(dry.out) && !dry.out.includes("(0)"), dry.out);
}
void L;
