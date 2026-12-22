// Driver for tests/min/control-ui.sh: the Hub's Pull request checks page (#checks, release 11.250.0 item 2). Prints "PASS <leg>" or "FAIL <leg>: <why>".
// New file: control-ui.ts owns the shell and the run views, control-verify-routes.ts the route; no fixture owns this page.
// K1 to K5 draw ChecksView from fixed data. K4 feeds it what checkRunFor (loki-ts) really writes for every kind, so a change of that text breaks it.
// K6 to K8 run the whole built UI in a real browser against a stand-in server on a free loopback port: no GitHub, no model, no Hub process.
// The browser is the installed Chrome, else Playwright's own. With neither, K6 to K8 print SKIP here and FAIL in CI.
// Planted defects (run 2026-12-19 on a scratch copy holding lanes A, D and E's work in progress, each restored after; the legs that went red):
//   P1 Checks.tsx checkRows sorts by time only: K1, K2, K4b, K7. P2 the empty state is dropped: K3. P3 verify_pr.ts checkRunFor renames its Why heading:
//   K4, K4b, K7. P4 a check with no kind and a neutral conclusion reads Not proven: K1. P5 a test cut short can still be copied: K4b.
//   P6 each filter shows the count of the whole list: K5. P7 rows carry aria-selected, which a link may not: K6, K7. P8 the focus does not follow an
//   opened row on a phone: K7. P9 Refresh asks without refresh=1: K8.
//   P10 to P24 (run 2026-12-19 on a scratch merge of the five lanes): P10 a Verified check ignores its conclusion: K1. P11 red without a kind reads A test
//   fails: K1, K2, K3, K5, K7. P12 an all clear over results that cannot be sorted: K3. P13 an all clear that claims every repository: K3. P14 a link whose
//   repository could not be read says merged or closed: K3, K7b. P15 nothing is drawn while a link is read: K3, K7b. P16 a failed list of repositories is
//   dropped: K3. P17 an added repository goes last: K8. P18 the focus jumps to the old row when a filter is pressed: K7. P19 the reason stays behind Details:
//   K4. P20 the sign-in hint on every gh sentence: K3. P21 the placeholder can be copied: K4. P22 a row is marked while the detail is hidden: K2, K7.
//   P23 Escape acts behind the open search: K7. P24 "Checked 6m ago" is read aloud: K4.
// Usage: bun control-checks.ts <repo root>   (LOKI_CHECKS_SHOTS=<dir> also writes screenshots, desktop and 375 px, light and dark)
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.argv[2]!, CP = join(ROOT, "packages/control-plane"), UI = join(CP, "ui");
const leg = async (name: string, f: () => unknown): Promise<void> => { try { await f(); console.log(`PASS ${name}`); } catch (e) { console.log(`FAIL ${name}: ${String((e as Error).message ?? e).split("\n").slice(0, 4).join(" ").slice(0, 600)}`); } };
const ok = (c: unknown, why: string): void => { if (!c) throw new Error(why); };
const eq = (a: unknown, b: unknown, why: string): void => ok(JSON.stringify(a) === JSON.stringify(b), `${why}: got ${JSON.stringify(a)}, want ${JSON.stringify(b)}`);

const ck = await import(join(UI, "src/components/Checks.tsx"));
const vp = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));
const { renderToStaticMarkup } = await import(join(UI, "node_modules/react-dom/server.js"));
const { createElement } = await import(join(UI, "node_modules/react/index.js"));

// ---- fixed data: one result of every kind, its text written by checkRunFor itself ----
const NOW = Date.parse("2026-12-19T12:00:00Z"), at = (min: number): string => new Date(NOW - min * 60_000).toISOString();
const HEAD = "b".repeat(40), TEST = "it('logs in twice', () => {\n  expect(login()).toBe('ok')\n})\n\n**Why**\n\n- a line of the test that looks like a heading\n";
const base = { pr: { repo: "acme/web", number: 1 }, base: "a".repeat(40), head: HEAD, criteria: 0, blocked: false, notes: ["the install left out fsevents: it does not run on Linux"], reasons: [] as string[], checks: ["npx vitest run tests/login.test.ts"],
  issues: [{ ref: "acme/web#9", author: "o", association: "OWNER", updatedAt: null, trusted: true }], image: "node:22-bookworm-slim@sha256:0", durations: { total_s: 41 } };
const ERR = "AssertionError: expected 'expired' to be 'ok'";
const RES: Record<string, Record<string, unknown>> = {
  VERIFIED: { ...base, verdict: "VERIFIED", source: "issue" },
  TESTED: { ...base, verdict: "TESTED", source: "pr-tests", reasons: [vp.TESTED_TEXT], suggestedCheck: "npx vitest run tests/login.test.ts", suggestedTest: { path: "tests/login.test.ts", content: TEST } },
  FAILED: { ...base, verdict: "NOT PROVEN", failed: true, source: "pr-tests", firstError: ERR, reasons: ["1 test(s) fail on the pull request and not on the base commit: tests/login.test.ts"] },
  NOT_PROVEN: { ...base, verdict: "NOT PROVEN", source: "pr-tests", reasons: ["the pull request's own tests pass on the base commit too"] },
  NO_PROOF: { ...base, verdict: "NOT PROVEN", noProof: true, checks: [], reasons: ["no linked issue has a Check line, and the pull request changes no test"] },
  // Verified against a branch that is not the default one: verify_pr.ts sets limit and writes this note, and the check is neutral.
  OTHER_BRANCH: { ...base, verdict: "VERIFIED", source: "issue", limit: "the pull request targets dev, not the default branch", notes: [...base.notes, "the pull request targets dev, not the default branch: the tests on the branch it targets count as the base commit's"] },
  BLOCKED: { ...base, verdict: "NOT PROVEN", blocked: true, checks: [], reasons: ["`package.json` has no lockfile next to it, so its dependencies cannot be installed"] },
};
type Out = { conclusion: string; external_id?: string; output: { title: string; summary: string } };
const runOf = (k: string): Out => (k === "OTHER_COMMIT" ? vp.checkRunFor(RES["TESTED"], "c".repeat(40)) : vp.checkRunFor(RES[k]));
const check = (k: string, min: number, over: object = {}): object => { const r = runOf(k); return { kind: k === "OTHER_BRANCH" ? "VERIFIED" : k, conclusion: r.conclusion, title: r.output.title, summary: r.output.summary, url: "https://github.com/acme/web/runs/1", completed_at: at(min), ...over }; };
const pr = (repo: string, number: number, title: string, c: object | null, min = 30): object => ({ number, title, url: `https://github.com/${repo}/pull/${number}`, author: "dana", head_sha: HEAD, updated_at: at(min), check: c });
// What the runner printed, as the plan words it (item 1): shown under Why, the line as code.
const withError = (form: (e: string) => string): object => { const c = check("FAILED", 200) as { summary: string }; return { ...c, summary: c.summary.includes("The first error the test runner printed") ? c.summary : c.summary.replace("**Why**\n", `**Why**\n\nThe first error the test runner printed (text from the pull request's own run):${form(ERR)}\n`) }; };
// Checks without a kind, with the titles Loki 11.247 to 11.249 wrote (git show v11.248.0:loki-ts/src/commands/verify_pr.ts).
const OLD_NOT_PROVEN = "Not proven: the checks ran and did not hold", old = (conclusion: string | null, title: string): object => ({ kind: null, conclusion, title, summary: "**NOT PROVEN**\n\nplain", url: null, completed_at: at(3000) });
const WEB = [pr("acme/web", 11, "Keep people signed in after a password change", check("TESTED", 5)), pr("acme/web", 12, "Show the order total in the basket", check("VERIFIED", 2)), pr("acme/web", 13, "Retry a failed login once", withError((e) => `\n\n    ${e}`)),
  pr("acme/web", 14, "Round prices the same way everywhere", check("NOT_PROVEN", 90)), pr("acme/web", 15, "Update the footer links", null, 8)];
const API = [pr("acme/api", 4, "Move the worker to Node 24", check("BLOCKED", 1)), pr("acme/api", 5, "Reword the rate limit message", check("NO_PROOF", 50)), pr("acme/api", 6, "Log the request id", old("failure", OLD_NOT_PROVEN))];
const answer = (repo: string, prs: object[], over: object = {}): object => ({ repo, read_at: at(0), truncated: false, prs, ...over });
const read = (answer: object | null, over: object = {}): object => ({ answer, error: null, status: answer ? 200 : 0, loading: false, at: NOW, ...over });
const READS = { "acme/web": read(answer("acme/web", WEB)), "acme/api": read(answer("acme/api", API)) };
const KNOWN = ["acme/web", "acme/api"];
const draw = (p: object): string => renderToStaticMarkup(createElement(ck.ChecksView, { known: KNOWN, reads: READS, now: NOW, ...p }));
const words = (html: string): string => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const rowsOf = (html: string): { key: string; chip: string; text: string }[] => [...html.matchAll(/<a class="row"[\s\S]*?<\/a>/g)].map((m) => ({ key: /data-pr="([^"]+)"/.exec(m[0])![1]!, chip: words(/<span class="chip[^"]*">([^<]+)</.exec(m[0])![1]!), text: words(m[0]) }));

await leg("K1 one row per pull request, each chip with its word and the check's own title as the sentence", () => {
  const rows = rowsOf(draw({ query: { show: "all" } })), chip = Object.fromEntries(rows.map((r) => [r.key, r.chip]));
  eq(chip, { "acme/web#13": "A test fails", "acme/api#4": "Blocked", "acme/web#14": "Not proven", "acme/api#6": "Not proven", "acme/api#5": "Nothing to run", "acme/web#15": "No check yet", "acme/web#11": "Tested", "acme/web#12": "Verified" }, "chips");
  for (const k of ["TESTED", "VERIFIED", "FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED"]) ok(rows.some((r) => r.text.includes(runOf(k).output.title)), `no row says: ${runOf(k).output.title}`);
  ok(rows.find((r) => r.key === "acme/web#12")!.text.includes("checked 2m ago"), "the row says how long ago");
  eq([["success", "VERIFIED"], ["failure", "OLDER"], ["neutral", "OLDER"], ["timed_out", "BLOCKED"], [null, "NONE"]].map(([c]) => ck.stateOf({ kind: null, conclusion: c, title: "", summary: "", url: null, completed_at: null })), ["VERIFIED", "OLDER", "OLDER", "BLOCKED", "NONE"], "a check without a kind or a title is read from its conclusion alone, and red alone does not say a test fails");
  const titled: [string, string, string][] = [["failure", OLD_NOT_PROVEN, "NOT_PROVEN"], ["failure", "Not proven: a test fails on this pull request", "FAILED"], ["neutral", "Not proven: the tests that ran do not show that the change works", "NOT_PROVEN"],
    ["neutral", "Blocked: Loki could not run the checks (this says nothing about the code)", "BLOCKED"], ["neutral", "No proof: there was nothing Loki could run", "NO_PROOF"], ["neutral", "Tested: the pull request's own tests fail on the base commit and pass here", "TESTED"],
    ["success", "Verified: the linked issue's check fails on the base commit and passes here", "VERIFIED"], ["neutral", "Verified, but not against the default branch: the linked issue's check fails on the base commit and passes here", "OTHER_BRANCH"], ["neutral", "No result for this commit", "NONE"]];
  for (const [c, title, want] of titled) eq(ck.stateOf(old(c, title)), want, `an earlier Loki wrote "${title}" (${c})`);
  for (const k of Object.keys(RES)) eq(ck.stateOf(check(k, 1)), k, "the state of what checkRunFor writes"), eq(ck.stateOf({ ...check(k, 1), kind: null }), k, "the same result without its kind");
  eq([ck.sentenceOf({ kind: null, conclusion: "timed_out", title: "" }), ck.sentenceOf({ kind: null, conclusion: null, title: "" })], ["The check did not finish (timed out).", "Loki verify is still running on the latest commit."], "a check with no title still gets a sentence");
});

await leg("K2 the default list holds what needs a person, red first and then blocked, also when the red one is older; each filter holds its own rows", () => {
  eq(rowsOf(draw({})).map((r) => r.key), ["acme/web#13", "acme/api#4"], "needs a look"); // the red check is 200 minutes old, the blocked one 1 minute
  eq(rowsOf(draw({ query: { show: "all" } })).map((r) => r.key).slice(0, 2), ["acme/web#13", "acme/api#4"], "all starts the same way");
  eq(["verified", "tested", "unproven", "none"].map((show) => rowsOf(draw({ query: { show } })).map((r) => r.key).join()), ["acme/web#12", "acme/web#11", "acme/web#14,acme/api#6,acme/api#5", "acme/web#15"], "the other filters");
  eq(rowsOf(draw({ query: { show: "all", repo: "acme/api" } })).length, API.length, "one repository");
  const d = draw({}); ok(d.includes("Retry a failed login once</h2>"), "a wide screen shows the first row's detail without a click"); ok(!/class="split open"/.test(d), "a phone shows the list until a row is opened");
  ok(/class="split open"/.test(draw({ query: { pr: "acme/web#12" } })), "an opened row replaces the list on a phone");
  ok(!/aria-current="true"|<h2/.test(draw({ narrow: true })), "with the detail out of sight no row is marked as the one on screen");
  const dev = [pr("acme/web", 21, "Merge into dev", check("OTHER_BRANCH", 3)), WEB[1]!], side = (query: object): string => draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", dev)) }, query });
  eq(rowsOf(side({ show: "verified" })).map((r) => r.key), ["acme/web#12"], "proven against another branch is not under Verified"); eq(rowsOf(side({ show: "branch" })).map((r) => `${r.key} ${r.chip}`), ["acme/web#21 Verified, other branch"], "it has its own chip and filter");
  const t = words(side({ show: "branch", pr: "acme/web#21" })); ok(t.includes("The proof is against the branch dev , not the default branch. Check who put the tests there") && !t.includes("needs nothing more"), `what to do: ${t.slice(0, 900)}`);
  ok(/<span class="chip idle">Verified, other branch</.test(side({ show: "branch" })), "its chip is not green");
});

await leg("K3 every state has its own sentence and a next step", () => {
  const one = (r: object, p: object = {}): string => words(draw({ known: ["acme/web"], reads: { "acme/web": r }, ...p })), has = (t: string, s: string): void => ok(t.includes(s), `missing "${s}" in: ${t.slice(0, 400)}`);
  has(words(draw({ known: null, reads: {} })), "Reading GitHub"); has(words(draw({ reads: {} })), "Reading GitHub");
  has(one(read(answer("acme/web", []))), "No open pull request in these repositories.");
  ok(!draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [])) } }).includes('class="filters"'), "no filters over an empty list");
  const none = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [WEB[4]!])) } });
  has(words(none), "None of these pull requests has a Loki verify check. Set it up on a repository's page."); ok(none.includes('href="#repo/acme%2Fweb/checks"'), "the link to the tab with the card"); ok(!words(none).includes("Nothing needs a look"), "no check at all is not an all clear");
  has(one(read(answer("acme/web", [WEB[1]!]))), "Nothing needs a look. Show the open pull request");
  const out = "The GitHub CLI (gh) is not signed in, or its sign-in has expired. Run gh auth login, then refresh.", err = read(null, { error: out, status: 502 });
  has(one(err), `Could not read acme/web. ${out}`);
  const hint = (error: string): boolean => one(read(null, { error, status: 502 })).includes("Sign in with gh auth login on the machine");
  eq([out, "This GitHub sign-in is not authorized for the organization's single sign-on. Run gh auth refresh, authorize it for the organization on GitHub, then refresh.", "This GitHub sign-in may not read this. Its token lacks the permission, or the organization does not allow it.",
    "Loki needs the GitHub CLI (gh) to read the pull requests. Install it, then run gh auth login.", "GitHub did not find this repository, or this sign-in cannot see it. Check gh auth status, then refresh.", "You are not logged in to any GitHub hosts."].map(hint), [false, false, false, false, false, true], "the sign-in hint only where signing in is the fix and is not said yet");
  ok(!one(err).includes("No open pull request"), "a failed read is not an empty list");
  ok(!one(read(null, { error: "GitHub took too long to answer. Try again in a moment.", status: 502 })).includes("Sign in with"), "a slow GitHub is not a sign-in problem");
  const part = draw({ reads: { ...READS, "acme/api": err } }); has(words(part), "Could not read acme/api."); eq(rowsOf(part).map((r) => r.key), ["acme/web#13"], "one repository failing does not hide the others");
  const kept = draw({ reads: { ...READS, "acme/api": { ...READS["acme/api"], error: out, status: 502 } } }); eq(rowsOf(kept).length, 2, "a failed refresh keeps the rows already read");
  // An all clear speaks only of what was read.
  const NONE_OPEN = read(answer("acme/web", [])), CLEAR = read(answer("acme/web", [WEB[1]!]));
  has(words(draw({ reads: { "acme/web": NONE_OPEN, "acme/api": err } })), "No open pull request in acme/web. acme/api was not read."); has(words(draw({ reads: { "acme/web": CLEAR, "acme/api": err } })), "Nothing needs a look in acme/web. acme/api was not read.");
  has(words(draw({ known: ["acme/web", ...Array.from({ length: 10 }, (_, i) => `acme/r${i}`)], reads: { "acme/web": CLEAR, ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`acme/r${i}`, NONE_OPEN])) } })), "Nothing needs a look in acme/web, acme/r0 and 8 more.");
  has(one(read(answer("acme/web", [WEB[1]!], { truncated: true }))), "Nothing needs a look among the pull requests read.");
  const blocked = one(read(answer("acme/web", [{ ...WEB[1]!, check: old("neutral", "Blocked: Loki could not run the checks (this says nothing about the code)") }]))); ok(!blocked.includes("Nothing needs a look") && blocked.includes("acme/web #12"), "an earlier Loki's Blocked needs a look");
  const older = one(read(answer("acme/web", [{ ...WEB[1]!, check: old("failure", OLD_NOT_PROVEN) }]))); has(older, "No red or blocked result, but 1 result comes from an earlier version of Loki, which did not say whether a test fails."); ok(!older.includes("Nothing needs a look"), "no all clear over it");
  // Only a repository added by hand is known, and the Hub could not say which others there are, or has not yet.
  const lost = words(draw({ known: ["acme/web"], added: ["acme/web"], knownError: "The Hub did not answer.", reads: { "acme/web": CLEAR } })); has(lost, "Could not list every repository Loki has worked in. The Hub did not answer. Try again"); has(lost, "Nothing needs a look in acme/web.");
  ok(!words(draw({ known: ["acme/web"], listing: true, reads: { "acme/web": CLEAR } })).includes("Nothing needs a look."), "no all clear while the repositories are still being listed");
  const away = one(read(null, { error: "loopback only", status: 403 })); has(away, "This page reads GitHub with the login of the machine that serves the Hub, so it works only when you open the Hub on that machine."); ok(!away.includes("loopback"), "no developer word");
  const empty = draw({ known: [], reads: {} }); has(words(empty), "Loki has not worked in a GitHub repository on this machine yet."); ok(/<input[^>]*placeholder="owner\/name"/.test(empty), "a repository can be named");
  has(words(draw({ known: null, knownError: "The Hub did not answer.", reads: {} })), "The Hub did not answer. Try again");
  const many = Array.from({ length: 13 }, (_, i) => `acme/r${i}`); has(words(draw({ known: many, reads: {} })), "3 more repositories were not read."); eq(ck.askFor(many, undefined).length, 10, "ten at most"); eq(ck.askFor(many, "acme/r12"), ["acme/r12"], "a picked one is always read");
  has(one(read(answer("acme/web", WEB, { truncated: true }))), "acme/web has more open pull requests. These are the 5 that changed last.");
  has(words(draw({ query: { pr: "acme/web#99" } })), "acme/web#99 is not among the open pull requests read here. It may be merged or closed.");
  // A link to one pull request, where a phone shows nothing but the detail.
  const link = (r: object | null): string => { const h = draw({ known: [], reads: r ? { "acme/web": r } : {}, query: { pr: "acme/web#13" } }); return words(h.slice(h.indexOf('<section class="detail"'))); };
  eq(ck.askFor([], undefined, "acme/web#13"), ["acme/web"], "a link's own repository is read"); eq(ck.askFor(many, undefined, "acme/web#13").length, 10, "still ten at most");
  has(link(null), "Pull request checks Reading GitHub"); has(link(err), `Could not read acme/web. ${out} Try again`); has(link(read(null, { error: "loopback only", status: 403 })), "it works only when you open the Hub on that machine.");
  for (const r of [null, err, read(null, { error: "loopback only", status: 403 })]) ok(!link(r).includes("merged or closed"), "closed is said only after a good read");
  has(link(read(answer("acme/web", [WEB[4]!], { truncated: true }))), "acme/web#13 is not among the 1 open pull requests that changed last"); has(link(read(answer("acme/web", WEB))), "Retry a failed login once");
});

await leg("K4 the detail splits what checkRunFor really writes, for every kind, and loses none of it", () => {
  const plain = (s: string): string => s.replace(/`/g, "").replace(/\s+/g, ""); // spaces differ where code is drawn in its own element
  for (const k of [...Object.keys(RES), "OTHER_COMMIT"]) {
    const { title, summary } = runOf(k).output, t = ck.splitCheck(summary), names = t.parts.map((p: { name: string }) => p.name), res = RES[k];
    const html = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [pr("acme/web", 1, "A title", check(k, 5))])) }, query: { pr: "acme/web#1" } });
    const detail = html.slice(html.indexOf('<section class="detail"')), outside = words(detail.replace(/<details[\s\S]*?<\/details>/g, "")), full = plain(words(detail));
    ok(outside.includes(title), `${k}: the title is the first sentence`);
    // every line of the check is on the page, apart from its Markdown marks
    for (const l of summary.split("\n")) { const w = plain(l.replace(/^- |^ {4}/, "").replace(/^\*\*([^*]+)\*\*/, "$1")); if (!w || /^`{3,}/.test(l) || /^\*\*[A-Z ]+\*\*$/.test(l)) continue; const want = w.replace(/^Whatran\((.+)\)$/, "$1").replace(/^Howtomakeitprovable$/, "Whattodonext").replace(/ThereasonisunderWhy\.$/, ""); ok(full.includes(want), `${k}: lost "${want.slice(0, 120)}"`); }
    if (k === "OTHER_COMMIT") { ok(outside.includes("Re-run the check."), "another commit's result says what to do"); continue; }
    ok(names.every((n: string) => ["What ran", "Why", "What this does not show", "Notes"].includes(n)), `${k}: a heading this page does not know: ${names.join(", ")}`);
    ok(t.commits?.startsWith("Base `aaaaaaa` against head `bbbbbbb`"), `${k}: the commits line`);
    eq(names.includes("What ran"), (res!["checks"] as string[]).length > 0, `${k}: What ran`);
    eq(names.includes("What this does not show"), k === "VERIFIED" || k === "OTHER_BRANCH" || k === "TESTED", `${k}: What this does not show`);
    eq(t.next.length > 0, k !== "VERIFIED" && k !== "OTHER_BRANCH", `${k}: how to make it provable`);
    ok(outside.includes("What to do next"), `${k}: what to do next is not behind a click`);
    if (["FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED"].includes(k)) ok(plain(outside).includes(plain((res!["reasons"] as string[])[0]!)) && !outside.includes("under Why"), `${k}: the reason is in view, without a click: ${outside}`);
    const fill = summary.includes("<the test command"); eq(fill, ["FAILED", "NOT_PROVEN", "NO_PROOF", "BLOCKED"].includes(k), `${k}: the placeholder`);
    if (fill) ok(words(detail).includes("Replace the part in angle brackets with your test command first.") && !/<button[^>]*>Copy</.test(detail), `${k}: a line to fill in is not offered to copy`);
    ok(/<span[^>]*aria-live="off"[^>]*>Checked /.test(detail), `${k}: the clock is not read aloud each minute`);
    for (const s of ["the install left out fsevents", "Where it ran"]) ok(!outside.includes(s), `${k}: "${s}" belongs behind Details`);
    ok(/<summary>Details<\/summary>/.test(detail) && !/<details[^>]* open/.test(detail), `${k}: Details are closed`);
    ok(detail.includes('href="https://github.com/acme/web/pull/1"') && detail.includes("Open on GitHub"), `${k}: the link to GitHub`);
  }
  const tested = ck.blocksOf(ck.splitCheck(runOf("TESTED").output.summary).next).filter((b: { t: string }) => b.t === "code");
  eq(tested.length, 1, "one block to copy"); ok(tested[0].text.startsWith("```loki-test path=tests/login.test.ts\nit('logs in twice'") && tested[0].text.includes("looks like a heading") && tested[0].text.trimEnd().endsWith("Check: `npx vitest run tests/login.test.ts`"), `the block is what goes into the issue: ${tested[0].text}`);
});

await leg("K4c the plain reason leaves out the command, which stays under What ran; a reason with no command, or a result with none, is whole; a test's name is drawn as code", () => {
  const cmd = `cd 'backend' && PATH="$PWD/node_modules/.bin:$PATH" vitest run 'tests/unit/${"long-name-".repeat(40)}.test.ts'`, why = "the pull request's tests fail in Loki's container (exit 1), so Loki cannot tell whether the change or the container is the cause";
  const run = vp.checkRunFor({ ...RES["NOT_PROVEN"]!, checks: [cmd], reasons: [`${why}: ${cmd}`], firstError: "boom", firstErrorTest: "tests/a.test.ts" }, "b".repeat(40)), t = ck.splitCheck(run.output.summary);
  eq([ck.withoutCommand(`${why}: ${cmd}`, t), ck.withoutCommand("no test: none found", t), ck.withoutCommand(`${why}: ${cmd}`, { ...t, parts: [] })], [`${why}.`, "no test: none found", `${why}: ${cmd}`], "reasons");
  const h = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [pr("acme/web", 1, "t", { ...check("NOT_PROVEN", 5), summary: run.output.summary })])) }, query: { pr: "acme/web#1" } }), outside = words(h.slice(h.indexOf('<section class="detail"')).replace(/<details[\s\S]*?<\/details>/g, ""));
  ok(!outside.includes("node_modules") && words(h).includes("node_modules"), `the command is only under Details: ${outside}`); ok(h.includes('<span class="cmd">tests/a.test.ts</span>') && !outside.includes("`tests"), "the test's name");
});
await leg("K4d a Tested result whose package suite could not be judged says in view that other tests were not checked; an ordinary one does not", () => {
  const not = "other tests were not checked, so Loki does not know whether the change breaks one: the package suite exits 1 with no test report on the base commit and on the pull request alike (npm test)";
  const at4 = (res: object): string => { const o = vp.checkRunFor(res).output, h = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [pr("acme/web", 1, "t", { ...check("TESTED", 5), title: o.title, summary: o.summary })])) }, query: { pr: "acme/web#1" } }); return words(h.slice(h.indexOf('<section class="detail"')).replace(/<details[\s\S]*?<\/details>/g, "")); };
  const limited = at4({ ...RES["TESTED"]!, suiteUnjudged: true, reasons: [...(RES["TESTED"]!["reasons"] as string[]), not] });
  ok(limited.includes("the full suite could not be judged") && limited.includes(`O${not.slice(1)}`), limited); ok(!at4(RES["TESTED"]!).includes("ther tests were not checked"), "an ordinary result");
});
await leg("K4b the first error is shown as text above what to do next, in each form the check can write it; a pull request cannot draw markup or a link of its own", () => {
  for (const form of [(e: string) => `\n\n    ${e}`, (e: string) => ` \`${e}\``, (e: string) => `\n\n\`${e}\``, (e: string) => `\n\n\`\`\`text\n${e}\n\`\`\``]) {
    const t = ck.splitCheck((withError(form) as { summary: string }).summary); eq(t.firstError, ERR, "the error"); const why = t.parts.find((p: { name: string }) => p.name === "Why").lines.join("\n"); ok(why.includes("fail on the pull request and not on the base") && !why.includes("```"), `Why keeps its reason and no stray fence: ${why}`);
  }
  const gone = ck.splitCheck((withError((e) => `\n\n\`${e}\`\n\n\`left-pad\` was not installed in the container.`) as { summary: string }).summary.replace(/(`AssertionError[^\n]*`)\n(?!\n`left-pad)/, "$1\n\n`left-pad` was not installed in the container.\n"));
  eq([gone.firstError, gone.errorSays[1]], [ERR, "`left-pad` was not installed in the container."], "a missing package is named beside the error");
  const long = ck.blocksOf(["````text", "```loki-test path=a.test.ts", "half a test"]); eq(long, [{ t: "code", text: "```loki-test path=a.test.ts\nhalf a test", cut: true }], "a check cut short");
  const half = check("TESTED", 5) as { summary: string }, cutAt = half.summary.indexOf("expect(login())"), cut = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [pr("acme/web", 1, "t", { ...half, summary: half.summary.slice(0, cutAt) })])) }, query: { pr: "acme/web#1" } });
  ok(words(cut).includes("This text is too long to show whole.") && !/<button[^>]*>Copy</.test(cut), "half a test is never offered to copy");
  const d = draw({}), text = words(d.slice(d.indexOf('<section class="detail"'))); ok(text.indexOf("The first error") > 0 && text.indexOf(ERR) < text.indexOf("What to do next"), "the order"); ok(text.includes("Fix what fails and push."), "the next step for a red check");
  const evil = { kind: "FAILED", conclusion: "failure", title: "<img src=x onerror=alert(1)>", summary: "**NOT PROVEN**\n\n**Why**\n\n- <script>alert(1)</script> `[a](javascript:alert(1))`", url: "javascript:alert(1)", completed_at: at(1) };
  const h = draw({ known: ["acme/web"], reads: { "acme/web": read(answer("acme/web", [{ ...pr("acme/web", 1, "<b>x</b>", evil), url: "javascript:alert(1)" }])) } }); ok(!/<script|<img|<b>x|href="javascript/.test(h), "markup from a pull request was drawn");
});

await leg("K5 no sample text, no score, no total that is not a count of the rows read, and nothing that says Loki covers more than the check", () => {
  for (const show of ["needs", "all"]) {
    const html = draw({ query: { show } }), t = words(html);
    ok(!/sample|demo|lorem|score|%|coverage|trend|life ?cycle|level/i.test(t.replace(/"[^"]*"/g, "")), `a word that does not belong: ${/.{20}(sample|demo|lorem|score|%|coverage|trend|life ?cycle|level).{20}/i.exec(t)?.[0]}`);
    const pills = [...html.matchAll(/<button aria-pressed="[^"]+">([^<]+)<\/button>/g)].map((m) => m[1]);
    eq(pills, ["Needs a look 2", "Verified 1", "Tested 1", "Not proven 3", "No check yet 1", "All 8"], "every count is a count of rows");
  }
  ok(words(draw({})).includes("Verified and Tested show that tests went from failing to passing. They do not show that the change is complete."), "what the words do not mean");
  ok(!/[\u2013\u2014]|\p{Extended_Pictographic}/u.test(readFileSync(join(UI, "src/components/Checks.tsx"), "utf8")), "a dash or picture character in the source");
});

// ---- the whole UI in a real browser ----
const { chromium } = await import(join(CP, "node_modules/playwright-core/index.mjs"));
const launch = async () => { for (const o of [{ channel: "chrome" }, {}]) { try { return await chromium.launch({ ...o, timeout: 20_000 }); } catch { /* try the next one */ } } return null; };
const dir = mkdtempSync(join(tmpdir(), "loki-control-checks-")), shots = process.env["LOKI_CHECKS_SHOTS"];
let browser: Awaited<ReturnType<typeof launch>> = null, server: ReturnType<typeof Bun.serve> | null = null;
try {
  browser = await launch();
  if (!browser) console.log(process.env["CI"] ? "FAIL K6 to K8: no Chrome on this machine, and this is CI" : "SKIP K6 to K8: no Chrome on this machine");
  else {
    const built = await Bun.build({ entrypoints: [join(UI, "src/main.tsx")], outdir: dir, target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
    ok(built.success, `the UI did not build: ${built.logs.join(" ").slice(0, 300)}`);
    writeFileSync(join(dir, "index.html"), '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki Hub</title><link rel="icon" href="data:,"><link rel="stylesheet" href="main.css"></head><body><div id="root"></div><script type="module" src="main.js"></script></body></html>');
    const asked: string[] = [], live = (a: object): object => { const shift = Date.now() - NOW; return JSON.parse(JSON.stringify(a), (_k, v) => (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) ? new Date(Date.parse(v) + shift).toISOString() : v)); };
    let work: string[] = KNOWN; const none = { values: [], more: false };
    const says: Record<string, () => Response | Promise<Response>> = {}; // what one repository answers instead, for the states a person meets on a bad day
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (req) => {
      const u = new URL(req.url), json = (b: unknown, status = 200): Response => Response.json(b, { status });
      if (u.pathname === "/v1/verify-pr/checks") { asked.push(u.search); const r = u.searchParams.get("repo")!; return says[r] ? says[r]!() : r === "acme/web" ? json(live(answer(r, WEB))) : r === "acme/api" ? json(live(answer(r, API))) : json(live(answer(r, []))); }
      if (u.pathname === "/v1/work") return json({ ...{ work: [], counts: { needs: 0, running: 0, delivered: 0, history: 0, all: 0 }, total: 0, next_cursor: null, hidden: { count: 0, examples: [] } }, facets: { actors: none, models: none, runners: none, repos: { values: work.map((value) => ({ value, n: 1 })), more: false } } });
      if (u.pathname === "/v1/stream") return new Response(new ReadableStream({ start() { /* held open: no run changes */ } }), { headers: { "content-type": "text/event-stream" } });
      if (u.pathname === "/v1/runs") return json({ runs: [], next_cursor: null });
      if (u.pathname === "/health") return json({ version: "0.0.0", installed_version: "0.0.0" });
      if (u.pathname.startsWith("/v1/")) return json({ error: "not served by the stand-in" }, 404);
      const f = Bun.file(join(dir, u.pathname === "/" ? "index.html" : u.pathname.slice(1))); return new Response(f);
    } });
    const url = `http://127.0.0.1:${server.port}/`, axeSrc = readFileSync(join(CP, "node_modules/axe-core/axe.min.js"), "utf8");
    const SIZES = { desktop: { width: 1440, height: 900 }, phone: { width: 375, height: 812 } } as const;
    const open = async (size: keyof typeof SIZES, scheme: "light" | "dark", hash: string, until = ".list .filters, .list form") => {
      const ctx = await browser!.newContext({ viewport: SIZES[size], colorScheme: scheme, reducedMotion: "reduce" }), page = await ctx.newPage(), errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message)); page.setDefaultTimeout(10_000);
      await page.goto(`${url}#${hash}`); await page.waitForSelector(until, { state: "attached" });
      return { page, errors, close: () => ctx.close() };
    };
    const key = (p: { evaluate: (f: string) => Promise<unknown> }): Promise<unknown> => p.evaluate("decodeURIComponent(location.hash)");

    await leg("K6 axe-core finds nothing on the page, at desktop width and at 375 px, light and dark, list and open row; the page never scrolls sideways", async () => {
      const bad: string[] = [];
      for (const size of ["desktop", "phone"] as const) for (const scheme of ["light", "dark"] as const) for (const [name, hash] of [["list", "checks?show=all"], ["red", "checks?pr=acme%2Fweb%2313"], ["tested", "checks?pr=acme%2Fweb%2311"]] as const) {
        const { page, errors, close } = await open(size, scheme, hash), where = `${size} ${scheme} ${name}`;
        try {
          await page.waitForSelector(name === "list" ? ".list a.row" : ".detail h2");
          if (shots) await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}.png`) });
          await page.evaluate("document.querySelectorAll('details').forEach((d) => { d.open = true; })");
          if (shots) await page.screenshot({ path: join(shots, `${size}-${scheme}-${name}-open.png`) });
          await page.evaluate(axeSrc);
          const found = (await page.evaluate("axe.run(document.querySelector('.split')).then((r) => r.violations.map((v) => v.id + ': ' + v.nodes.slice(0, 3).map((n) => n.html.slice(0, 90) + ' ' + (n.any[0] ? n.any[0].message : '')).join(' | ')))")) as string[];
          bad.push(...found.map((f) => `${where}: ${f}`));
          const wide = await page.evaluate("[document.documentElement, ...document.querySelectorAll('.list, .detail')].filter((e) => e.scrollWidth > e.clientWidth + 1).map((e) => e.className + ' ' + e.scrollWidth + '>' + e.clientWidth).join()");
          if (wide) bad.push(`${where}: sideways scroll ${wide}`); bad.push(...errors.map((e) => `${where}: page error ${e}`));
        } finally { await close(); }
      }
      if (process.env["LOKI_CHECKS_SHOTS"]) for (const b of bad) console.error(b);
      ok(bad.length === 0, `${bad.length} findings, the first: ${bad[0]}`);
    });
    await leg("K7 from the keyboard: j and k step the rows and the arrows do not, Escape returns to the list and, on a phone, the focus follows and Tab reaches Copy", async () => {
      const { page, close } = await open("desktop", "light", "checks");
      try {
        await page.waitForSelector('.list a.row[aria-current="true"]');
        await page.keyboard.press("j"); eq(await key(page), "#checks?pr=acme/api#4", "j opens the second row, the first is already shown");
        await page.keyboard.press("ArrowDown"); eq(await key(page), "#checks?pr=acme/api#4", "an arrow does not step the rows"); await page.keyboard.press("k"); eq(await key(page), "#checks?pr=acme/web#13", "k goes back up");
        await page.keyboard.press("Escape"); eq(await key(page), "#checks", "Escape");
        await page.evaluate("location.hash = '#checks?show=all&pr=acme%2Fweb%2314'"); await page.waitForSelector('.detail h2:has-text("Round prices")'); // the open row stays in the list under the filter
        await page.focus('.filters button:has-text("Not proven")'); await page.keyboard.press("Enter"); await page.waitForSelector('.filters button[aria-pressed="true"]:has-text("Not proven")');
        await page.evaluate("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))"); ok(String(await page.evaluate("document.activeElement.textContent")).startsWith("Not proven"), "a filter keeps the focus");
      } finally { await close(); }
      const ph = await open("phone", "light", "checks");
      try {
        await ph.page.focus('.list a.row[data-pr="acme/web#13"]'); await ph.page.keyboard.press("Enter"); await ph.page.waitForSelector(".detail h2");
        eq(await ph.page.evaluate("[document.activeElement.tagName, getComputedStyle(document.querySelector('.list')).display].join()"), "H2,none", "the focus moves to the opened pull request");
        await ph.page.keyboard.press("Tab"); eq(await ph.page.evaluate("document.activeElement.textContent"), "Copy the error", "the next stop");
        await ph.page.keyboard.press("Escape"); await ph.page.waitForSelector(".list a.row"); eq(await ph.page.evaluate("document.activeElement.dataset.pr"), "acme/web#13", "the focus returns to the same row");
        eq(await ph.page.evaluate("document.querySelectorAll('.list a.row[aria-current]').length"), 0, "nothing is open, so no row is marked");
        await ph.page.keyboard.press("j"); await ph.page.waitForSelector(".detail h2"); eq(await key(ph.page), "#checks?pr=acme/web#13", "j opens the first row, the most important one");
        await ph.page.keyboard.press("ControlOrMeta+k"); await ph.page.waitForSelector("dialog[open]"); await ph.page.keyboard.press("Escape"); await ph.page.waitForSelector("dialog[open]", { state: "detached" }); eq(await key(ph.page), "#checks?pr=acme/web#13", "Escape belongs to the open search, not to the page behind it");
      } finally { await ph.close(); }
    });
    await leg("K7b a link to one pull request on a phone says what it waits for and why it cannot show it, with a way back", async () => {
      let go: () => void = () => undefined;
      const held = new Promise<void>((r) => { go = r; });
      const see = async (f: () => Response | Promise<Response>, text: string, then?: (p: Awaited<ReturnType<typeof open>>["page"]) => Promise<void>): Promise<void> => {
        says["acme/web"] = f; const { page, close } = await open("phone", "light", "checks?pr=acme%2Fweb%2313", ".detail .back");
        try {
          await page.waitForSelector(`.detail:has-text("${text}")`); ok(await page.isVisible(".detail .back"), "the way back"); ok(!(await page.innerText(".detail")).includes("merged or closed"), `"${text}" is not "merged or closed"`);
          if (shots) await page.screenshot({ path: join(shots, `phone-link-${text.replace(/\W+/g, "-").slice(0, 20)}.png`) });
          await then?.(page);
        } finally { go(); await close(); delete says["acme/web"]; } // go: an answer still held back would keep the server, and this run, from ending
      };
      await see(async () => { await held; return Response.json(live(answer("acme/web", WEB))); }, "Reading GitHub", async (p) => { go(); await p.waitForSelector('.detail h2:has-text("Retry a failed login once")'); });
      await see(() => Response.json({ error: "loopback only" }, { status: 403 }), "only when you open the Hub on that machine");
      await see(() => Response.json({ error: "GitHub took too long to answer. Try again in a moment." }, { status: 502 }), "Could not read acme/web. GitHub took too long", async (p) => { delete says["acme/web"]; await p.click('.detail button:text-is("Try again")'); await p.waitForSelector('.detail h2:has-text("Retry a failed login once")'); });
    });
    await leg("K8 one click copies the text for the issue; a filter is in the address; Refresh asks GitHub again; a repository added here is read, kept and can be removed", async () => {
      const { page, close } = await open("desktop", "light", "checks?show=tested");
      try {
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        await page.click('.detail .btn:text-is("Copy")'); await page.waitForSelector('.detail [role="status"]:has-text("Copied.")');
        const got = (await page.evaluate("navigator.clipboard.readText()")) as string; ok(got.startsWith("```loki-test path=tests/login.test.ts\n") && got.trimEnd().endsWith("Check: `npx vitest run tests/login.test.ts`"), `copied: ${got}`);
        await page.click('.filters button:has-text("Verified")'); eq(await key(page), "#checks?show=verified", "the filter's address"); await page.waitForSelector('.detail h2:has-text("Show the order total")');
        const before = asked.length; await page.click('button:text-is("Refresh")'); await page.waitForSelector('button:text-is("Refresh"):enabled'); eq(asked.slice(before).sort(), ["?repo=acme%2Fapi&refresh=1", "?repo=acme%2Fweb&refresh=1"], "Refresh");
        work = []; await page.evaluate("location.hash = '#checks'"); await page.reload(); await page.fill(".list input.inp", "not a name"); await page.click('button:text-is("Add it to this page")'); await page.waitForSelector('[role="alert"]:has-text("owner/name")');
        await page.fill(".list input.inp", "https://github.com/acme/web"); await page.keyboard.press("Enter"); await page.waitForSelector('.list a.row[data-pr="acme/web#13"]');
        await page.reload(); await page.waitForSelector('.list a.row[data-pr="acme/web#13"]'); await page.click('summary:text-is("Add a repository")'); await page.click('button:text-is("Remove")'); await page.waitForSelector('h3:text-is("Which repository?")');
        work = Array.from({ length: 12 }, (_, i) => `acme/r${i}`); says["acme/new"] = () => Response.json(live(answer("acme/new", [pr("acme/new", 1, "Just added", check("FAILED", 1))])));
        await page.reload(); await page.waitForSelector('.list:has-text("2 more repositories were not read.")'); await page.click('summary:text-is("Add a repository")'); await page.fill(".list input.inp", "acme/new"); await page.keyboard.press("Enter"); await page.waitForSelector('.list a.row[data-pr="acme/new#1"]');
      } finally { await close(); }
    });
  }
} catch (e) { console.log(`FAIL K6 to K8 setup: ${String((e as Error).message).slice(0, 400)}`); }
finally { await browser?.close().catch(() => undefined); await server?.stop(true); rmSync(dir, { recursive: true, force: true }); }
process.exit(0);
