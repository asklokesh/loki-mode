import "./home-guard.ts";
// Driver for tests/min/control-ui.sh: the Loki verify setup card on a repository's page, the one line of Home, and the network card on Deploy
// and connect (release 11.250.0, items 3 and 4). Prints "PASS <leg>" or "FAIL <leg>: <why>". New file: control-ui.ts draws from fixed props only; these
// legs also open the real components in a browser (switch, copy, axe-core, widths), with GitHub's answers stubbed. Nothing leaves this machine.
// Usage: bun control-setup.ts <repo root> [<folder for screenshots>]
//
// Planted defects used to prove these legs can fail (each run once, then restored):
//   Review fixes: U1 drop the sentence of what it can run; never draw `none`; U2 always the self-hosted sentence; U3 "The check is on" back; U4c the sign-in advice on every 502;
//   U3c drop the focus listener; U3d noAction={pick ?? false}; U3e Refresh disabled={st.loading}, or drop its `if (!st.loading)`; U6 drop clip from the setup card; N1 change NETWORK_NOTE.
//   U1b VerifySetup.tsx newPage: always d.link. U2 VerifySetup.tsx file: always d.file (the caller file under the switch). U3 VerifySetup.tsx on:
//   `d ? d.installed ?? { version: null } : null` (claims "on" when the file is not there). U4 setupError: drop the 403 line.
//   U6 VerifySetup.tsx: drop tabIndex from the file box. U7 Repo.tsx: draw the issues card first. U3b VerifySetup.tsx: drop refresh=1. N1 Connect.tsx: drop one line of NETWORK_LINES; docs/verify-pr.md: change one line.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, relative } from "node:path";
const ROOT = process.argv[2]!, SHOTS = process.argv[3];
const CP = join(ROOT, "packages/control-plane"), ui = join(CP, "ui/src");
const { createElement } = await import(join(CP, "ui/node_modules/react/index.js"));
const { renderToStaticMarkup } = await import(join(CP, "ui/node_modules/react-dom/server.js"));
const vs = await import(join(ui, "components/VerifySetup.tsx"));
const { HomeView } = await import(join(ui, "components/Home.tsx"));
const cn = await import(join(ui, "components/Connect.tsx"));
const rp = await import(join(ui, "components/Repo.tsx"));
const { HttpError } = await import(join(ui, "api.ts"));
const { fitLines, initWorkflow, newFileLink } = await import(join(ROOT, "loki-ts/src/commands/verify_pr.ts"));

const leg = (name: string, f: () => void | Promise<void>): Promise<void> => Promise.resolve().then(f).then(() => console.log(`PASS ${name}`), (e: Error) => console.log(`FAIL ${name}: ${String(e?.message ?? e).replace(/\s+/g, " ").slice(0, 900)}`));
const ok = (c: unknown, w: string): void => { if (!c) throw new Error(w); };
const noop = (): void => {};
const html = (el: unknown): string => renderToStaticMarkup(el);
/** The words a person reads: tags out, entities back, white space as one space. */
const words = (h: string): string => h.replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").replace(/ ([.,:])(?=\s|$)/g, "$1");
const has = (h: string, ...w: string[]): void => { for (const x of w) ok(words(h).includes(x), `missing "${x}" in: ${words(h).slice(0, 600)}`); };
const hasNot = (h: string, ...w: string[]): void => { for (const x of w) ok(!words(h).includes(x), `"${x}" must not be there`); };

const FIT = ["Candidate tests detected from repository files. Runner execution and base dependencies are unchecked.", "  candidate tests      12 files: vitest in web, pytest in api", "  install              npm ci, install scripts off", "  not checked          whether the tests need a network, a database or install scripts: those fail in the container"];
const file = initWorkflow("11.250.0"), file_no_action = initWorkflow("11.250.0", { runsOn: "ubuntu-latest" });
const setup = (o: Record<string, unknown> = {}) => ({ repo: "acme/api", default_branch: "main", installed: null, file, file_no_action, link: newFileLink("github.com", "acme/api", "main", file), fit: FIT, ...o });
const card = (o: Record<string, unknown> = {}, st: Record<string, unknown> = {}, p: Record<string, unknown> = {}): string =>
  html(createElement(vs.VerifySetupView, { repo: "acme/api", st: { data: setup(o), err: null, loading: false, ...st }, noAction: false, onNoAction: noop, onRefresh: noop, startOpen: true, ...p }));
/** The file box's text, exactly. */
const shown = (h: string): string => (/<pre[^>]*>([\s\S]*?)<\/pre>/.exec(h)?.[1] ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
const hrefs = (h: string): string[] => [...h.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!.replace(/&#x27;/g, "'").replace(/&amp;/g, "&"));

await leg("a #token= link signs a signed-out browser in; over a live kept sign-in it is only stripped; a kept token that answers 401 gives way to it", async () => {
  const api = await import(join(ui, "api.ts")), g = globalThis as Record<string, unknown>, was = [g.localStorage, g.sessionStorage, g.location, g.history, g.fetch];
  const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
  let status = 200, reloads = 0; const asked: string[] = [];
  const at = { hash: "", pathname: "/", search: "", reload: () => { reloads++; } };
  [g.localStorage, g.sessionStorage, g.location, g.history] = [store(), store(), at, { replaceState: () => { at.hash = ""; } }];
  g.fetch = async (url: string, init: { headers: Record<string, string> }) => { asked.push(`${url} ${init.headers["authorization"]}`); if (!status) throw new Error("no answer"); return { status }; };
  const open = async (token: string): Promise<string | null> => { at.hash = `#token=${token}`; api.authToken(); ok(at.hash === "", "the token stays in the address bar"); await new Promise((r) => setTimeout(r, 0)); return api.authToken(); };
  try {
    ok((await open("first")) === "first" && !asked.length, "signed out, the link does not sign in");
    for (const s of [200, 403, 503, 0]) { status = s; ok((await open("second")) === "first" && !reloads, `a kept sign-in gave way on ${s}`); }
    ok(asked.every((a) => a === "/v1/whoami Bearer first"), `asked: ${asked.join(" | ")}`);
    status = 401; ok((await open("second")) === "second" && reloads === 1, "a dead kept token blocks the link");
  } finally { [g.localStorage, g.sessionStorage, g.location, g.history, g.fetch] = was; }
});
await leg("a refused request reaches the person as a sentence with a next step, also from a route that answers with say alone", async () => {
  const api = await import(join(ui, "api.ts"));
  const said = async (body: unknown): Promise<string> => (await api.failIfNotOk(new Response(JSON.stringify(body), { status: 409 })).then(() => null, (e: unknown) => (e as Error).message)) ?? "no error";
  for (const [body, want] of [[{ ok: false, say: "An update of this pull request is running now." }, "An update of this pull request is running now. Reload the page to see where it stands."],
    [{ success: false, message: "Run x is not paused" }, "Run x is not paused. Reload the page to see where it stands."], [{ error: "this run is still running; stop it first", code: "still_running" }, "this run is still running; stop it first"], [{ error: "the CLI said no", code: "cli_refused" }, "the CLI said no"]] as const) { const got = await said(body); ok(got === want, `got "${got}" want "${want}"`); }
});
await leg("U1 not set up: the sentence, what it can run, the three steps in order, the file byte for byte, and GitHub's page with the file filled in", () => {
  const h = card();
  for (const x of [h, card({ fit: null })]) { has(x, 'It can run vitest, jest, pytest and bun tests. With other tests it says "No proof".', "which GitHub may charge for on private repositories"); ok(words(x).indexOf("It can run vitest") < words(x).indexOf("Add this file"), "what it can run comes after the steps"); }
  // A repository with no test it can run: init's own line, once, before step 1.
  const no = fitLines(ROOT, ["README.md"]), line = no[1]!.trim(), nh = card({ fit: no });
  ok(/^No tests for a supported runner were detected\./.test(line), `init's line is now: ${line}`); ok(words(nh).split(line).length === 2 && words(nh).indexOf(line) < words(nh).indexOf("Add this file"), "the line is not said once, before step 1"); hasNot(h, "test was found");
  has(h, "Loki verify on pull requests", "This repository does not run the check yet.", "Add this file as .github/workflows/loki-verify.yml on main.", "When the file is on main, close and reopen an open pull request that has no merge conflict.", "Under Pull request checks, or on the pull request.", "Open GitHub with the file filled in");
  hasNot(h, "no cost"); ok((h.match(/<h3[^>]*>[1-3]\. /g) ?? []).length === 3 && words(h).indexOf("1. Add the file") < words(h).indexOf("2. See a result now") && words(h).indexOf("2. See a result now") < words(h).indexOf("3. Read the result"), "three numbered steps in order");
  ok(shown(h) === file, "the file differs from initWorkflow");
  ok(hrefs(h).includes(newFileLink("github.com", "acme/api", "main", file)), "the link is not the server's");
  ok(hrefs(h).includes("#checks?repo=acme%2Fapi"), `no link to this repository's checks: ${hrefs(h).filter((x) => x.startsWith("#"))}`);
});
await leg("U2 the switch shows the longer file that calls no action, names its runner, and opens GitHub without the short file filled in", () => {
  const h = card({}, {}, { noAction: true });
  has(h, "My organisation allows only its own actions", "Not sure? On GitHub, open your organisation's Settings, then Actions, then General.", "It runs on GitHub's own machines. If you use your own runners, replace ubuntu-latest with their label everywhere in the file.");
  has(card({ file_no_action: initWorkflow("11.250.0", { runsOn: "self-hosted" }) }, {}, { noAction: true }), "with the label self-hosted", "To use GitHub's own machines, replace that label with ubuntu-latest everywhere in the file.");
  ok(/<label[^>]*><input type="checkbox"[^>]*checked=""/.test(h), "the switch is a checked checkbox inside its label");
  ok(shown(h) === file_no_action && file_no_action !== file, "the longer file is not the one shown");
  ok(!hrefs(h).some((x) => x.includes("&value=")) && hrefs(h).includes(newFileLink("github.com", "acme/api", "main")), "the link still fills in the short file");
  hasNot(h, "with the file filled in");
});
await leg("U3 the file is there: its branch and version, a newer file only when the Hub's is newer, what to do when no result comes, and never 'on' (GitHub may refuse to run it)", () => {
  const same = card({ installed: { version: "11.250.0" } }), old = card({ installed: { version: "11.9.0" } }), ahead = card({ installed: { version: "11.251.0" } }), odd = card({ installed: { version: null } });
  has(same, "The file is on main. It uses loki-mode 11.250.0.", "See its results on Pull request checks", "open the repository's Actions tab on GitHub. If it says the workflow is not allowed, replace the file below and tick the box.");
  for (const x of [same, old, ahead, odd]) hasNot(x, "The check is on");
  hasNot(same, "A newer file is available.", "Add this file"); hasNot(ahead, "A newer file is available."); hasNot(odd, "A newer file is available.", "null");
  has(odd, "The file is on main. It does not say which version of loki-mode it uses.");
  has(old, "The file is on main. It uses loki-mode 11.9.0. A newer file is available.", "Copy the file", "Update the file", "If loki-verify-pr.yml is not in it, tick the box below.", "runs-on", "require-verified");
  ok(shown(old) === file, "the newer file is not shown");
  // A server that reads the old file's settings: the card says what the new one keeps, and does not send the person to look for it.
  const kept = card({ installed: { version: "11.9.0", no_action: true, runs_on: "linux-big", require_verified: true } }, {}, { noAction: true });
  has(kept, "This one keeps require-verified and the runner label linux-big from your file."); hasNot(kept, "Look at the old file first");
  ok(hrefs(old).includes("https://github.com/acme/api/edit/main/.github/workflows/loki-verify.yml"), "an existing file opens in GitHub's editor, not the new-file page");
  hasNot(card(), "The file is on main.");
});
await leg("U4 each state has its own sentence: reading, not signed in, not on this machine, an older Hub, no checkout, not a GitHub name", () => {
  const bad = (e: unknown, host = "localhost"): string => card({}, { data: null, err: vs.setupError(e, host) });
  has(card({}, { data: null, loading: true }), "Reading GitHub");
  // A second read keeps the preview form, and what was typed in it, on the page; nothing on the card is claimed until it answers.
  const again = card({ installed: { version: "11.9.0", no_action: false, runs_on: null, require_verified: false } }, { loading: true });
  has(again, "Reading GitHub"); has(again, "Open pull request number"); hasNot(again, "confirms the workflow file", "Workflow status is unknown");
  has(bad(new HttpError(502, "The GitHub CLI (gh) is not signed in.")), "The GitHub CLI (gh) is not signed in. Sign in with gh auth login on the machine that serves this page.");
  has(bad(new HttpError(502, "gh is not signed in. Run gh auth login, then refresh.")), "Run gh auth login, then refresh. Do that on the machine that serves this page."); for (const x of ["GitHub took too long to answer. Try again in a moment.", "GitHub gave no default branch for this repository. It may be empty."]) hasNot(bad(new HttpError(502, x)), "gh auth login"); 
  // U4c: the sign-in advice only where signing in helps.
  const net = bad(new HttpError(502, "GitHub could not give this repository: error connecting to api.github.com")), perm = bad(new HttpError(502, "This GitHub sign-in may not read this. Its token lacks the permission, or the organization does not allow it."));
  has(net, "error connecting to api.github.com. Try Refresh in a moment."); has(perm, "Ask an admin of the organisation to allow it."); for (const x of [net, perm]) hasNot(x, "gh auth login", "Sign in with");
  has(bad(new HttpError(403, "loopback only")), vs.NOT_HERE); has(bad(new HttpError(404, "x"), "hub.example.com"), vs.NOT_HERE);
  has(bad(new HttpError(404, "x")), "This control service does not set up the check yet."); hasNot(bad(new HttpError(403, "This token lacks a scope.", "scope_missing")), vs.NOT_HERE);
  has(card({ fit: null }), "Loki has no copy of this repository on this machine, so it cannot read its files here. To see this, run loki verify-pr init inside a copy of the repository. It also writes the file there if it is missing.");
  has(card({}, {}, { repo: "control-plane", st: { data: null, err: null, loading: true } }), "The check works on repositories on GitHub");
  for (const l of ["12 files: vitest in web, pytest in api", "npm ci, install scripts off", FIT[0]!]) has(card(), l);
  for (const [t, want] of [["acme/api", "acme/api"], [" https://github.com/acme/.github/pull/3?x=1 ", "acme/.github"], ["github.com/a/b.git", "a/b"], ["control-plane", null], ["a/..", null], ["a/b c", null], ["https://evil.example/a/b", null]] as const) ok(vs.ownerName(t) === want, `ownerName(${t}) = ${vs.ownerName(t)}`);
});
const row = (id: string, o: Record<string, unknown>) => ({ id, pr: 7, kind: "without_hunk", file: `src/${id}.ts`, lines: "3-5", wrong: true, suite: "fail", check: "not_proven", reason: `reason ${id}`, ...o });
const planted = (o: Record<string, unknown>, st: Record<string, unknown> = {}, props: Record<string, unknown> = {}): string => html(createElement(vs.PlantedView, { canAct: true, onStart: noop, onStop: noop, st: { data: { repo: "acme/api", state: "done", sentence: "The server's own sentence.", prs: 3, prs_done: 3, not_made: 0, rows: [], per_version_s: 40, ...o }, err: null, loading: false, busy: null, said: null, ...st }, ...props }));
const buttons = (h: string): string[] => [...h.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => words(m[1]!).trim());
const ALWAYS = "Planted versions are easier to catch than real mistakes. Counts, not an accuracy rate. Read a change before you merge it.";
await leg("P1 planted wrong versions: each state from fixed data, and no Start while busy or running", () => {
  const none = planted({ state: "none", per_version_s: null, prs: null, prs_done: null, not_made: null });
  has(none, "Planted wrong versions", "Not run", "It needs Docker", "It calls no AI model and posts nothing.", "Time per version: not measured here yet. The number of versions is known only once it runs.", ALWAYS);
  ok(buttons(none).join() === "Start", `buttons: ${buttons(none)}`);
  has(planted({ state: "done", per_version_s: 41.333333333333336 }), "Done", "The server's own sentence.", "Time per version: 41 seconds.", "Pull requests done: 3 of 3", ALWAYS);
  has(planted({ state: "stopped", prs_done: null }), "Stopped", "Pull requests done: unknown of 3");
  const running = planted({ state: "running", prs_done: 1 }, { said: "Started." });
  has(running, "Running", "Pull requests done: 1 of 3", "Started.", ALWAYS); ok(buttons(running).join() === "Stop", `while running: ${buttons(running)}`);
  const stopping = planted({ state: "stopping" });
  has(stopping, "Stopping after the version now running"); ok(!buttons(stopping).length, `while stopping: ${buttons(stopping)}`);
  ok(!buttons(planted({ state: "none" }, { busy: "start" })).includes("Start"), "Start while busy");
  has(planted({ per_version_s: 0.4 }), "Time per version: under 1 second.");
  for (const state of ["none", "running"]) ok(!buttons(planted({ state }, {}, { canAct: false })).length, `${state}: a button for a viewer who is not the owner`);
  const no = planted({ state: "no_checkout", say: "No copy of this repository is on this machine." });
  has(no, "No copy of this repository is on this machine.", ALWAYS); ok(!buttons(no).length, "Start with no checkout");
  ok(planted({}, { data: null }) === "", "draws without an answer or an error (a 404)");
});
await leg("P2 planted wrong versions: null reads unknown, and each row is in its group", () => {
  const h = planted({ rows: [row("a", { check: "verified", suite: "pass" }), row("b", { suite: "pass" }), row("c", {}), row("d", { wrong: false }), row("e", { wrong: null, pr: null, lines: null, reason: null, suite: null, check: null })] });
  const text = words(h), titles = ["Wrong, and the Loki check let it through (1)", "Wrong, passed the tests, not the Loki check (1)", "Other wrong ones (1)", "Not shown wrong (1)", "Unknown (1)"];
  const at = titles.flatMap((t, i) => [text.indexOf(t), text.indexOf(`src/${"abcde"[i]}.ts`)]);
  ok(at.every((n, i) => n >= 0 && (!i || n > at[i - 1]!)), `rows are not under their groups: ${at} in ${text}`);
  has(h, "#unknown, without_hunk, src/e.ts, lines unknown, tests unknown, check unknown: unknown");
  ok((h.match(/<details/g) ?? []).length === 1, "one details");
});
(globalThis as Record<string, unknown>).location ??= { hash: "", origin: "http://127.0.0.1", hostname: "127.0.0.1", reload: () => undefined }; // Home reads its address
const homeView = (o: Record<string, unknown>): string => html(createElement(HomeView, { needs: { a: { items: [], total: 0, next_cursor: null, can: { answer: true }, others: 0 }, error: null, loading: false, onRetry: noop, onDone: noop }, running: { rows: [], asOf: null, error: null, onRetry: noop }, done: { rows: [], asOf: null, error: null, onRetry: noop }, total: 0, canStart: true, repos: ["acme/api"], onStarted: noop, onMore: noop, ...o }));
await leg("U5c what is missing is one sentence, and a proposal is text that fills the box, or a link for a known hole", async () => {
  const { mapDoctor, missingOf } = await import(join(CP, "src/server/routes/doctor.ts"));
  const { missingFrom } = await import(join(ui, "lib/pages.ts"));
  const c = (name: string, status: string): Record<string, string> => ({ name, status, detail: "x" });
  const three = missingOf([c("Bun", "fail"), c("git", "fail"), c("Disk space", "fail")]);
  ok(three.say.startsWith("git is not installed") && three.more === 2, "git is not first");
  ok(missingOf([c("git", "pass"), c("gh", "warn")]) === null, "a warning gh or a pass counted");
  ok(missingOf([c("AI provider", "warn")]).do === "loki doctor --fix", "no model program is not counted");
  const mapped = mapDoctor(JSON.stringify({ checks: [{ name: "git", status: "fail", found: false }, { name: "curl", status: "pass", found: true }] }));
  ok(mapped[0].do !== null && mapped[1].do === null, "mapDoctor do");
  const mute = mapDoctor(JSON.stringify({ checks: [{ name: "git", status: "fail", found: true, version: null, problem: "failed" }, { name: "curl", status: "warn", found: true, version: null, problem: "timeout" }] }));
  ok(mute[0].detail === "found, but did not answer --version" && mute[1].detail === "did not answer --version in time, version unknown", `mapDoctor problem: ${mute[0].detail} / ${mute[1].detail}`);
  ok(missingFrom({ checks: [c("git", "fail")] })?.say === "git: x.", "old server fallback");
  ok(missingFrom({ checks: [c("git", "fail")], missing: null }) === null, "a null missing was replaced");
  const w = { kind: "issue", ref: "acme/api#4", title: "<img src=x onerror=1>", why: "It is small.", time: "about 12 minutes", cost: "not measured", from_runs: 0, start: { repo: "acme/api", issue: "4", words: null } };
  const no = homeView({ missing: { say: "Only this is missing.", do: null, command: false, more: 0 }, first: w }), yes = homeView({ first: w });
  ok((words(no).match(/Only this is missing\./g) ?? []).length === 1, "what is missing is not said once");
  has(no, "Loki cannot run yet:", "Fix it"); hasNot(yes, "Loki cannot run yet:");
  ok(yes.includes("&lt;img") && !yes.includes("<img src=x") && !hrefs(yes).some((h: string) => h.includes("onerror")), "outside text was not kept as text");
  // Plant: Home.tsx without the link of a hole: a known hole is proposed with nothing to press.
  const hole = { ...w, kind: "hole", ref: "left-pad 1.0.0 to 1.0.1", title: "Update left-pad 1.0.0 to 1.0.1", start: { repo: "acme/api", issue: null, words: null } };
  const h = homeView({ first: hole });
  ok(hrefs(h).includes("#repo/acme%2Fapi/holes") && !/<button[^>]*>Update left-pad/.test(h), "a known hole fills the start box, or has no way to its page");
});
await leg("U5d first verification links preserve repository scope and do not require start permission", () => {
  const enterprise = "github.enterprise.test:8443/acme/api";
  const hosted = homeView({ repos: [enterprise], canStart: false });
  has(hosted, "Find your first verification result", "Opening Safety checks is read-only.");
  ok(hrefs(hosted).includes("#repo/github.enterprise.test%3A8443%2Facme%2Fapi/checks") &&
    !hrefs(hosted).includes("#repo/acme%2Fapi/checks"), "the viewer's checks link preserves enterprise host and port");
  hasNot(hosted, "What should Loki build or fix?");
  const choose = homeView({ repos: [enterprise, "github.com/acme/api"] });
  has(choose, "Repository for the first check", enterprise, "github.com/acme/api");
  ok(!hrefs(choose).some((h: string) => h.endsWith("/checks")), "two exact repositories require a deliberate selection");
  const foreign = { kind: "issue", ref: "other/api#4", title: "Foreign suggestion", why: "Wrong repository.",
    start: { repo: "acme/api", issue: "4" } };
  hasNot(homeView({ first: foreign }), "Foreign suggestion", "Prepare other/api#4");
  hasNot(homeView({ running: { rows: [], asOf: Date.now(), error: null, onRetry: noop } }), "Find your first verification result");
});
await leg("U7 a repository's page draws the setup card once, under About, Safety checks, and only there", () => {
  const draw = (tab: string, part: string | null = null): string => html(createElement(rp.RepoView, { name: "acme/api", tab, part, d: { work: [], workErr: null, know: null, knowErr: "none" }, onShowWork: noop, issues: createElement("div", {}, "ISSUES CARD") }));
  const h = draw("about", "checks"); has(h, "Loki verify on pull requests", "Reading GitHub"); ok((h.match(/data-testid="verify-setup"/g) ?? []).length === 1, "the setup card is drawn twice");
  has(draw("issues"), "ISSUES CARD"); for (const t of ["work", "issues", "about"]) hasNot(draw(t), "Loki verify on pull requests");
});
await leg("N1 Connections ends with Details, which opens with what the check sends: every line, each with a file that exists; no Trackers or Chat box", () => {
  const h = html(createElement(cn.ConnectDetails, { startOpen: true }));
  const want = ["It runs on your GitHub runners. Your code is fetched there and stays there.", "It downloads loki-mode from the npm registry, Bun from GitHub or the npm registry, a container image from Docker Hub, and your own dependencies from the package registries your project uses. Packages your repository already lets run install scripts may download their own files.",
    "The pull request's code runs in containers with no network and no token.", "It writes one check on the pull request, through GitHub.", "It calls no model. It sends nothing to Loki's makers.", "This Hub reads the checks from GitHub with the login of the machine it runs on, and stores none of them."];
  has(h, "What the Loki verify check sends, and where", ...want, cn.NETWORK_NOTE); hasNot(h, "Trackers", "Chat", "Slack", "Jira");
  ok(words(h).indexOf(want[0]!) < words(h).indexOf("One machine, listening"), "what the check sends is not first");
  // docs/verify-pr.md says the same lines under the same heading: a line changed or cut in one and not the other is red.
  const docs = readFileSync(join(ROOT, "docs/verify-pr.md"), "utf8").split("\n## What the Loki verify check sends, and where\n")[1];
  if (docs === undefined) throw new Error("docs/verify-pr.md has no section on what the check sends");
  ok(docs.split("\n## ")[0]!.replace(/\s+/g, " ").trim().endsWith(` ${cn.NETWORK_NOTE}`), "docs/verify-pr.md does not end the section with the paragraph the page shows");
  { const said = docs.split("\n## ")[0]!.split(/\n- /).slice(1).map((l) => l.split("\n\n")[0]!.replace(/\s+/g, " ").trim().replace("If you run the Loki Hub, it reads", "This Hub reads")), shows = cn.NETWORK_LINES.map((n: { line: string }) => n.line); ok(JSON.stringify(said) === JSON.stringify(shows), `docs/verify-pr.md says ${JSON.stringify(said)}`); }
  for (const n of cn.NETWORK_LINES) ok(existsSync(join(ROOT, n.file)), `${n.file} is not in this tree`);
});

// ---- The Hub for other people: share, service, link, connect (release 13.18.0, cli-deploy lane). Written, not run on the day it was made. ----
// A stand-in Hub (one Bun.serve) answers /health, /v1/share and /open/ask; no unit is loaded and no real address is touched. HOME here is the driver's own.
const ctl = await import(join(ROOT, "loki-ts/src/commands/control.ts"));
const cred = await import(join(ROOT, "loki-ts/src/util/credential_env.ts"));
const reg = await import(join(ROOT, "loki-ts/src/cli/registry.ts"));
const { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const home = (): string => mkdtempSync(join(tmpdir(), "loki-setup-"));
const quiet = () => { const o: string[] = [], e: string[] = []; return { o, e, out: (t: string) => void o.push(t), err: (t: string) => void e.push(t) }; };
type Stand = { url: string; share: Record<string, unknown>; pid: number; puts: unknown[]; asks: unknown[]; stop: () => void };
function standIn(h: string): Stand {
  const st: Stand = { url: "", share: { on: false, port: 47822, names: [], cert_file: null, key_file: null, public_url: null }, pid: 100, puts: [], asks: [], stop: () => {} };
  let waiting = 0;
  const srv = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) {
    const u = new URL(r.url), j = (v: unknown, status = 200): Response => Response.json(v, { status });
    if (u.pathname === "/health") return j({ service: "loki-control", pid: st.pid });
    if (u.pathname === "/v1/share" && r.method === "PUT") {
      const b = (await r.json()) as Record<string, unknown>; st.puts.push(b);
      if (b.on !== undefined) st.share.on = b.on; if (b.port) st.share.port = b.port; if (b.names) st.share.names = b.names;
      if (b.cert) { st.share.cert_file = (b.cert as { cert_file: string }).cert_file; st.share.key_file = (b.cert as { key_file: string }).key_file; }
      st.pid++; return j({ ok: true, restarting: true });
    }
    if (u.pathname === "/v1/share") return j({ on: st.share.on, port: st.share.port, addresses: st.share.on ? [{ url: `http://192.168.1.20:${st.share.port}`, kind: "ip" }, { url: `http://marens-mac.local:${st.share.port}`, kind: "name" }] : [], names: st.share.names, encrypted: !!st.share.cert_file });
    if (u.pathname === "/open/ask" && r.method === "POST") { st.asks.push(await r.json()); waiting = 0; return j({ id: "a1", code: "K7Q-2MX", secret: "s3cret", expires_at: new Date(Date.now() + 60_000).toISOString(), ways: ["tab"] }); }
    if (u.pathname === "/open/ask/a1") { if (r.headers.get("x-ask-secret") !== "s3cret") return j({ error: "no" }, 403); return ++waiting < 2 ? j({ state: "waiting" }) : j({ state: "allowed", token: "lkt_abc.def", url: st.url }); }
    if (u.pathname === "/v1/whoami") return j({ kind: "user", actor: "Maren" });
    return j({ error: "none" }, 404);
  } });
  st.url = `http://127.0.0.1:${srv.port}`; st.stop = () => srv.stop(true); void h;
  return st;
}
const nap0 = (): Promise<void> => Promise.resolve();

await leg("S1 share, service, link and connect parse their flags and refuse the wrong ones, and the registry lists them under control and dashboard", async () => {
  const e = { HOME: home(), PATH: process.env.PATH } as NodeJS.ProcessEnv;
  const bad: [string, () => Promise<number>][] = [
    ["share --port x", () => ctl.shareCmd(["--port", "x"], e, { ...quiet() })], ["share --port 70000", () => ctl.shareCmd(["--port", "70000"], e, { ...quiet() })],
    ["share --cert alone", () => ctl.shareCmd(["--cert", "/tmp/none.pem"], e, { ...quiet() })], ["share --name bad name", () => ctl.shareCmd(["--name", "a b"], e, { ...quiet() })],
    ["share off --port", () => ctl.shareCmd(["off", "--port", "1"], e, { ...quiet() })], ["share --nope", () => ctl.shareCmd(["--nope"], e, { ...quiet() })],
    ["service nope", () => ctl.serviceCmd(["nope"], e, { ...quiet() })], ["service install --nope", () => ctl.serviceCmd(["install", "--nope"], e, { ...quiet() })],
    ["link --nope", () => ctl.linkCmd(["--nope"], e, { ...quiet() })], ["link --phone --setup", () => ctl.linkCmd(["--phone", "--setup"], e, { ...quiet() })], ["share off --phone", () => ctl.shareCmd(["off", "--phone"], e, { ...quiet() })], ["connect (no address, none kept)", () => ctl.connectCmd([], e, { ...quiet() })], ["connect two addresses", () => ctl.connectCmd(["a", "b"], e, { ...quiet() })],
  ];
  for (const [what, f] of bad) ok((await f()) === 2, `${what} did not exit 2`);
  for (const [what, f] of [["share", () => ctl.shareCmd(["--help"], e, quiet())], ["service", () => ctl.serviceCmd(["--help"], e, quiet())], ["link", () => ctl.linkCmd(["--help"], e, quiet())], ["connect", () => ctl.connectCmd(["--help"], e, quiet())]] as [string, () => Promise<number>][]) ok((await f()) === 0, `${what} --help did not exit 0`);
  const named = (subs: { name: string }[] | undefined): string[] => (subs ?? []).map((x) => x.name);
  for (const top of ["control", "dashboard"]) { const c = reg.REGISTRY.find((x: { name: string }) => x.name === top); for (const w of ["share", "service", "link", "connect"]) ok(named(c?.subcommands).includes(w), `registry: ${top} has no ${w}`); }
  ok(ctl.hubAddress("hub.example.com") === "https://hub.example.com" && ctl.hubAddress("192.168.1.20:47822") === "http://192.168.1.20:47822" && ctl.hubAddress("marens-mac.local:47822/") === "http://marens-mac.local:47822" && ctl.hubAddress("https://a.b") === "https://a.b" && ctl.hubAddress("not an address") === null, "hubAddress");
});
await leg("S2 share on prints the five lines exactly, a certificate changes the fifth, status and off say the right sentence", async () => {
  const h = home(), e = { HOME: h, PATH: process.env.PATH, LOKI_CONTROL_TOKEN: "t".repeat(64) } as NodeJS.ProcessEnv, st = standIn(h);
  try {
    const q = quiet(), d = { url: st.url, sleep: nap0, ...q };
    ok((await ctl.shareCmd(["--name", "Marens-Mac.local"], e, d)) === 0, `share on exited non-zero: ${q.e.join("")}`);
    ok(q.o.join("") === "Loki Hub is open to your network.\n  http://192.168.1.20:47822\n  http://marens-mac.local:47822\nPeople who open it see a sign-in page. Invite them in Settings, People.\nThe connection is not encrypted. Add a certificate: loki dashboard share --cert FILE --key FILE\nTurn it off: loki dashboard share off\n", `share printed: ${JSON.stringify(q.o.join(""))}`);
    ok(JSON.stringify(st.puts[0]) === JSON.stringify({ on: true, names: ["marens-mac.local"] }), `first PUT: ${JSON.stringify(st.puts[0])}`);
    const cert = join(h, "c.pem"), key = join(h, "k.pem"); writeFileSync(cert, "x"); writeFileSync(key, "y");
    const q2 = quiet(); ok((await ctl.shareCmd(["--port", "48000", "--cert", cert, "--key", key], e, { url: st.url, sleep: nap0, ...q2 })) === 0, `with cert: ${q2.e.join("")}`);
    const o2 = q2.o.join(""); ok(o2.split("\n")[4] === "The connection is encrypted with your certificate." && o2.includes(":48000") && !o2.includes("not encrypted"), `with cert printed: ${o2}`);
    const q3 = quiet(); await ctl.shareCmd(["status"], e, { url: st.url, ...q3 }); ok(q3.o.join("").startsWith("Loki Hub is open to your network."), "status when on");
    const q4 = quiet(); ok((await ctl.shareCmd(["off"], e, { url: st.url, sleep: nap0, ...q4 })) === 0 && q4.o.join("") === "Only this computer can open this Hub now.\n", `off printed: ${q4.o.join("")}${q4.e.join("")}`);
    ok(st.share.on === false, "the stand-in still has the switch on after off");
    const q5 = quiet(); await ctl.shareCmd(["status"], e, { url: st.url, ...q5 }); ok(q5.o.join("").startsWith("Only this computer can open this Hub."), `status when off: ${q5.o.join("")}`);
  } finally { st.stop(); rmSync(h, { recursive: true, force: true }); }
});
await leg("S3 service install writes the unit with PATH and HOME only and no token, KeepAlive or Restart=always, the set-up link, and uninstall removes exactly that file", async () => {
  const h = home(), secret = "f".repeat(64), e = { HOME: h, PATH: "/usr/bin:/bin", LOKI_CONTROL_TOKEN: secret, LOKI_API_KEY: "sk-secret" } as NodeJS.ProcessEnv, entry = ["/usr/bin/bun", "/opt/loki/loki.js"];
  try {
    const plist = ctl.launchdPlist(entry, e, "hub"), unit = ctl.systemdUnits(entry, e, "hub");
    for (const [what, t] of [["plist", plist], ["unit", unit.service]] as const) ok(!t.includes(secret) && !t.includes("sk-secret") && !/TOKEN|API_KEY/.test(t), `the ${what} holds a secret or a variable name`);
    ok(/<key>KeepAlive<\/key>\s*<true\/>/.test(plist) && /<key>RunAtLoad<\/key>\s*<true\/>/.test(plist) && !plist.includes("StartInterval") && plist.includes("<string>serve</string>") && plist.includes("dev.autonomi.loki.hub"), "plist shape");
    ok(unit.service.includes("Restart=always") && unit.service.includes("control serve") && unit.service.includes("WantedBy=default.target") && unit.timer === "", "systemd unit shape");
    ok(!ctl.launchdPlist(entry, e).includes("KeepAlive"), "the helper's plist changed");
    // Plant: drop absoluteEntries from stableLokiArgv. A login service has another working folder, so a relative PATH entry must not reach its unit.
    const links = join(h, "links");
    mkdirSync(links);
    symlinkSync(join(ROOT, "bin/loki"), join(links, "loki"));
    ok(ctl.stableLokiArgv({ ...e, PATH: links })?.join() === join(links, "loki"), "the launcher on PATH is not what the unit names");
    ok(ctl.stableLokiArgv({ ...e, PATH: relative(process.cwd(), links) })?.length !== 1, "a relative PATH entry is written into the unit");
    const old = ctl.systemdUnits(["/opt/old/loki.js"], e), at = ctl.unattendedFiles(e, "linux") as string[], q0 = quiet();
    mkdirSync(dirname(at[0]!), { recursive: true });
    writeFileSync(at[0]!, old.service);
    writeFileSync(at[1]!, old.timer);
    ok(!ctl.helperStartsHub(e, "linux"), "a unit whose program is gone still counts");
    ctl.unattended(["status"], e, { platform: "linux", ...q0 });
    ok(q0.o.join("").includes("/opt/old/loki.js, which no longer exists"), `status of a unit whose program is gone: ${q0.o.join("")}`);
    for (const f of at) rmSync(f);
    for (const platform of ["darwin", "linux"] as const) {
      const calls: string[][] = [], q = quiet(), st = standIn(h);
      try {
        const rc = await ctl.serviceCmd(["install", "--share"], e, { platform, entry, url: st.url, sleep: nap0, run: (a: string[]) => (calls.push(a), { ok: true, out: "" }), ...q });
        ok(rc === 0, `${platform} install: ${q.e.join("")}`);
        const files = ctl.unattendedFiles(e, platform, "hub") as string[]; ok(files.length === 1 && existsSync(files[0]!), `${platform}: the unit file is not there`);
        const text = readFileSync(files[0]!, "utf8"); ok(!text.includes(secret), `${platform}: token in the unit file`);
        const said = q.o.join(""); ok(said.includes(files[0]!) && said.includes("set-up") && (platform === "darwin" ? said.includes("starts when you log in") : said.includes("loginctl enable-linger")), `${platform}: what it says: ${said}`);
        ok(JSON.parse(readFileSync(cred.hubShareFile(e), "utf8")).on === true && (statSync(cred.hubShareFile(e)).mode & 0o777) === 0o600, `${platform}: --share did not write share.json 0600`);
        const q2 = quiet(); ok((await ctl.serviceCmd(["uninstall"], e, { platform, run: (a: string[]) => (calls.push(a), { ok: true, out: "" }), ...q2 })) === 0 && !existsSync(files[0]!), `${platform}: uninstall left the file`);
      } finally { st.stop(); }
    }
  } finally { rmSync(h, { recursive: true, force: true }); }
});
await leg("S4b connect to a Hub that cannot be reached names the next step and keeps nothing", async () => {
  const e = { HOME: home() }, q = quiet();
  const rc = await ctl.connectCmd(["http://192.0.2.1:1"], e, { fetchImpl: (async () => { throw new Error("no route"); }) as unknown as typeof fetch, ...q });
  ok(rc === 1 && q.e.join("").includes("loki dashboard share status") && !existsSync(join(e.HOME, ".loki", "credentials", "hub.json")), q.e.join(""));
});

await leg("S4 connect asks with the host name, shows the code, keeps hub.json 0600 under ~/.loki/credentials, connect off removes it, and hubToken prefers LOKI_CONTROL_TOKEN", async () => {
  const h = home(), e = { HOME: h, PATH: process.env.PATH } as NodeJS.ProcessEnv, st = standIn(h);
  try {
    ok(cred.hubShareFile(e) === join(h, ".loki", "control", "share.json"), "share.json is not beside the token");
    const q = quiet(), rc = await ctl.connectCmd([st.url], e, { sleep: nap0, host: "build-box", openUrl: () => false, ...q });
    ok(rc === 0, `connect: ${q.e.join("")}`);
    const said = q.o.join(""); ok(said.includes(`Open ${st.url} and check it shows this code: K7Q-2MX. Then press Connect.`) && said.includes(`${st.url}/#connect/K7Q-2MX`) && said.includes(`This computer now uses the Hub at ${st.url} as Maren`), `connect said: ${said}`);
    ok(JSON.stringify(st.asks[0]) === JSON.stringify({ kind: "computer", name: "build-box" }), `the ask: ${JSON.stringify(st.asks[0])}`);
    const f = cred.hubRecordFile(e); ok((statSync(f).mode & 0o777) === 0o600 && f === join(h, ".loki", "credentials", "hub.json"), "hub.json is not 0600 under ~/.loki/credentials");
    ok(cred.hubRecord(e)?.token === "lkt_abc.def" && cred.hubToken(e, st.url) === "lkt_abc.def", "hubToken did not read the kept token for the connected address");
    ok(cred.hubToken({ ...e, LOKI_CONTROL_TOKEN: "explicit" }, st.url) === "explicit", "LOKI_CONTROL_TOKEN did not win");
    ok(cred.namedHub(e) === st.url && cred.namedHub({ ...e, LOKI_CONTROL_URL: "https://b.example" }) === "https://b.example" && cred.namedHub({ HOME: h + "/none" }) === null, "the Hub a person named: LOKI_CONTROL_URL, else the connected one, else none");
    ok(cred.hubToken(e, "http://127.0.0.1:1") === undefined, "the kept token went to another address");
    ok(cred.connectAgain(e, st.url, 401).includes(`loki dashboard connect ${st.url}`) && cred.connectAgain(e, st.url, 500) === "" && cred.connectAgain(e, "http://127.0.0.1:1", 401) === "", "an ended sign-in says how to get a new one, for that Hub only");
    ok(!ctl.signInLink(`${st.url}/#setup`, e).includes("/open/"), "a person's token made an owner link");
    const q2 = quiet(); ok((await ctl.connectCmd(["off"], e, q2)) === 0 && !existsSync(f) && q2.o.join("").includes("no longer uses"), "connect off did not remove hub.json");
    ok(cred.hubToken(e, st.url) === undefined, "a token is still read after connect off");
    const at = quiet(), server = { ...e, LOKI_CONTROL_TOKEN: "f".repeat(64), LOKI_CONTROL_PUBLIC_URL: "https://loki.example.com" }; ok((await ctl.linkCmd(["--setup"], server, at)) === 0 && at.o.join("").startsWith("https://loki.example.com/open/") && at.o.join("").includes("do not share it"), `the link of a Hub on a server: ${at.o.join("").slice(0, 60)}${at.e.join("")}`);
  } finally { st.stop(); rmSync(h, { recursive: true, force: true }); }
});

// ---- The real components in a browser ----
/** An installed Chromium: playwright's own, else any headless shell in its cache (the home of the account: control-ui.sh gives this driver an empty HOME), else Chrome. */
async function browser(): Promise<any> {
  const { chromium } = await import(join(CP, "node_modules/playwright-core/index.mjs"));
  const home = process.platform === "darwin" ? `/Users/${userInfo().username}/Library/Caches` : (process.getuid?.() === 0 ? "/root/.cache" : `/home/${userInfo().username}/.cache`), cache = join(home, "ms-playwright");
  const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse().flatMap((d) => readdirSync(join(cache, d)).map((s) => join(cache, d, s, "chrome-headless-shell"))).filter((p) => existsSync(p)) : [];
  for (const o of [{}, ...shells.map((executablePath) => ({ executablePath })), { channel: "chrome" }]) { try { return await chromium.launch(o); } catch { /* the next one */ } }
  throw new Error("no Chromium to open the pages in: run 'bunx playwright install chromium-headless-shell' in packages/control-plane");
}
let b: any = null;
await leg("a browser opens for the legs below", async () => { b = await browser(); });
if (b) try {
  const ENTRY = join(ui, "control-setup-entry.tsx"); // in memory only, placed beside App.tsx so its imports resolve as App's do
  const entry = `import { createRoot } from "react-dom/client"; import { createElement as h } from "react"; import { Sprite } from "${ui}/components/Icon"; import { Repo } from "${ui}/components/Repo"; import { Home } from "${ui}/components/Home"; import { ConnectDetails } from "${ui}/components/Connect"; import { ToastHost } from "${ui}/components/Controls"; import { App } from "${ui}/App"; import "${ui}/styles/tokens.css"; import "${ui}/styles/parts.css";
    const name = new URLSearchParams(location.search).get("p"), at = new URLSearchParams(location.search).get("repo"), no = () => {};
    const page = name === "repo" ? h(Repo, { name: at, tab: "about", part: "checks", onShowWork: no, onHandIn: no }) : name === "start" ? h(Home, { tick: "0", repos: at ? [at] : [], folders: {}, canStart: true, me: null, onStarted: no, onMore: no }) : h("div", { className: "lk-scroll" }, h("div", { className: "lk-pad" }, h(ConnectDetails)));
    createRoot(document.getElementById("root")).render(name === "app" ? h(App) : h("div", { className: "lk-base" }, h(Sprite), h("div", { className: "lk-body" }, h("main", { className: "lk-page", id: "view" }, h("div", { className: "lk-view" }, page), h("div", { className: "lk-aside" }))), h(ToastHost)));`;
  const made = await Bun.build({ entrypoints: [ENTRY], files: { [ENTRY]: entry }, target: "browser", external: ["/fonts/*"], define: { "process.env.NODE_ENV": '"production"' } } as never).catch((e: unknown) => ({ success: false, logs: (e as AggregateError).errors ?? [e], outputs: [] as any[] }));
  ok(made.success, `bundle failed: ${made.logs.map(String).join("; ").slice(0, 400)}`);
  const js = await made.outputs.find((o: any) => o.path.endsWith(".js"))!.text(), css = ["tokens", "parts"].map((f) => readFileSync(join(ui, `styles/${f}.css`), "utf8")).join("\n"), axe = readFileSync(join(CP, "node_modules/axe-core/axe.min.js"), "utf8");
  const ORIGIN = "http://localhost:9";
  /** One page at one size and theme. answer: the setup route's status and body. The other Hub routes answer empty. */
  const open = async (q: string, o: { w?: number; dark?: boolean; answer?: () => [number, unknown]; work?: boolean } = {}): Promise<{ page: any; asked: string[] }> => {
    const ctx = await b.newContext({ viewport: { width: o.w ?? 1280, height: 900 }, colorScheme: o.dark ? "dark" : "light", reducedMotion: "reduce" });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN }).catch(noop);
    const page = await ctx.newPage(), asked: string[] = [];
    await page.route("**/*", (r: any) => {
      const u = new URL(r.request().url()), json = (status: number, body: unknown) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (u.origin !== ORIGIN) { asked.push(`OUTSIDE ${u.href}`); return r.abort(); }
      if (u.pathname === "/") return r.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Loki Hub</title><style>${css}</style></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>` });
      if (u.pathname === "/app.js") return r.fulfill({ contentType: "text/javascript", body: js });
      asked.push(u.pathname + u.search);
      if (u.pathname === "/v1/verify-pr/setup") return json(...(o.answer ?? (() => [200, setup()] as [number, unknown]))());
      if (u.pathname === "/v1/work") return json(200, { work: [], states: { all: 0 }, counts: { needs: 0, running: 0, delivered: 0, history: 0, all: 0 }, total: 0, next_cursor: null, hidden: { count: 0, examples: [] } });
      if (u.pathname === "/v1/runners") return json(200, { runners: [] });
      if (u.pathname === "/v1/doctor") return json(200, { checks: [{ name: "git", status: "pass", detail: "2.50" }] });
      if (u.pathname === "/v1/repos/issues") return json(200, { repo: "acme/api", key: "github.com/acme/api", issues: [], prs_checked: true, truncated: false, can_start: true, cannot_start_why: null, checkouts: [] });
      if (u.pathname === "/v1/repo/knowledge") return json(200, { repo: "acme/api", instructions: [], notes: [] });
      return json(404, { error: "no such route" });
    });
    await page.goto(`${ORIGIN}/${q}`); await page.waitForLoadState("networkidle");
    return { page, asked };
  };
  const text = (p: any): Promise<string> => p.evaluate(() => (document.querySelector("#view") as HTMLElement).innerText.replace(/\s+/g, " "));

  await leg("U2b in the browser: the switch and Copy work from the keyboard, Copied is announced, and what is copied is the file shown", async () => {
    const { page, asked } = await open("?p=repo&repo=acme%2Fapi"); await page.getByRole("button", { name: "Turn on" }).click();
    const clip = (): Promise<string> => page.evaluate(() => navigator.clipboard.readText());
    ok((await page.locator(".lk-panel pre.lk-code").textContent()) === file, "the short file is not shown first");
    await page.getByRole("button", { name: "Copy the file" }).focus(); await page.keyboard.press("Enter");
    await page.locator('[role="status"]', { hasText: "Copied" }).waitFor({ timeout: 3000 }); ok((await clip()) === file, "the short file was not copied");
    await page.getByRole("checkbox", { name: "My organisation allows only its own actions" }).focus(); await page.keyboard.press("Space");
    ok((await page.locator(".lk-panel pre.lk-code").textContent()) === file_no_action, "the switch did not change the file");
        await page.getByRole("button", { name: "Copy the file" }).press("Enter"); await page.getByText("Copied.", { exact: true }).nth(1).waitFor({ timeout: 3000 }); ok((await clip()) === file_no_action, "the longer file was not copied");
    ok(asked.filter((a) => a.startsWith("/v1/verify-pr/setup")).length === 1 && !asked.some((a) => a.startsWith("OUTSIDE")), `asked: ${asked.join(" ")}`);
    await page.context().close();
  });
  await leg("in the browser: a kept owner token has Sign out in the person menu, and pressing it drops the token", async () => {
    const { page } = await open("?p=app#token=" + "a".repeat(64));
    await page.getByRole("button", { name: /Local owner/ }).click(); await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForFunction(() => localStorage.getItem("loki-control-token") === null, null, { timeout: 5000 });
    await page.context().close();
  });
  await leg("U3b in the browser: Refresh turns the card to on after the file is added, and a failed Refresh withdraws the last answer and says why", async () => {
    let n = 0;
    const { page, asked } = await open("?p=repo&repo=acme%2Fapi", { answer: () => (++n === 1 ? [200, setup()] : n === 2 ? [200, setup({ installed: { version: "11.250.0" } })] : [502, { error: "GitHub took too long to answer. Try again in a moment." }]) });
    const refresh = page.getByRole("region", { name: "Loki verify on pull requests" }).getByRole("button", { name: "Refresh" });
    ok((await text(page)).includes("This repository does not run the check yet."), "first answer");
    await refresh.click(); await page.getByText("The file is on main. It uses loki-mode 11.250.0.").waitFor({ timeout: 3000 });
    ok(!(await text(page)).includes("Add this file"), "the steps stayed");
    await refresh.click(); await page.getByText("GitHub took too long to answer.", { exact: false }).waitFor({ timeout: 3000 });
    ok(!(await text(page)).includes("The file is on main."), "an answer GitHub could not confirm is still shown");
    ok(asked.filter((a) => a === "/v1/verify-pr/setup?repo=acme%2Fapi&refresh=1").length === 2, `Refresh reads the answer the server kept: ${asked.join(" ")}`);
    await page.context().close();
  });
  await leg("U3pr a pasted pull request keeps its number and stale revisions never produce a command", async () => {
    const { page } = await open("?p=repo&repo=acme%2Fapi#repo/acme%2Fapi/checks?pr=27");
    const head = "a".repeat(40), base = "b".repeat(40);
    try {
      const number = page.getByLabel("Open pull request number");
      ok(await number.inputValue() === "27", "the selected number survives navigation");
      let reads = 0;
      await page.route("**/v1/verify-pr/preview**", (r: any) => {
        const q = new URL(r.request().url()).searchParams;
        const valid = q.get("pr") === "27" && q.get("repo") === "acme/api" &&
          (reads % 2 === 0 ? !q.has("head") && !q.has("base") : q.get("head") === head && q.get("base") === base && q.get("preflight") === "1");
        reads++;
        return r.fulfill({ contentType: "application/json", body: JSON.stringify({ repo: "acme/api", number: 27, files: 2, branch: "main", base,
          head: valid && reads !== 2 ? head : "d".repeat(40),
          preflight: reads % 2 === 0 ? { ready: true, missing_tools: [], docker_daemon: "running" } : undefined }) });
      });
      for (const attempt of [1, 2]) {
        await page.getByRole("button", { name: "Preview pull request" }).click();
        await page.getByRole("button", { name: "Recheck revisions for local verification" }).click();
        if (attempt === 1) {
          await page.locator('[data-testid="verify-setup"] form [role="alert"]').waitFor({ timeout: 3000 });
          ok(!(await text(page)).includes("--expect-head"), "a changed head invalidates the preview");
        } else {
          await page.getByText(/loki verify-pr .*--expect-head/).waitFor({ timeout: 3000 });
          ok((await text(page)).includes("--expect-head " + head + " --expect-base " + base), "both revisions pinned");
          await number.fill("28");
          ok(!(await text(page)).includes("--expect-head"), "editing the number clears the old command");
        }
      }
      ok(reads === 4, "a preview needs an explicit user action and a separate recheck");
    } finally { await page.context().close(); }
  });
  await leg("U3independent a workflow read failure leaves local preview usable and a refusal or superseded selection holds", async () => {
    let allowed = true;
    const { page } = await open("?p=repo&repo=acme%2Fapi#repo/acme%2Fapi/checks?pr=27", {
      answer: () => allowed ? [502, { error: "GitHub could not read the workflow file." }] : [403, { error: "loopback only" }],
    });
    const head = "a".repeat(40), base = "b".repeat(40), seen: string[] = [];
    let release!: () => void, started!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const inFlight = new Promise<void>(resolve => { started = resolve; });
    try {
      await page.getByText("Workflow status is unknown.", { exact: false }).waitFor();
      await page.route("**/v1/verify-pr/preview**", async (route: any) => {
        const q = new URL(route.request().url()).searchParams, number = Number(q.get("pr"));
        ok(route.request().method() === "GET" && q.get("repo") === "acme/api", "preview read is scoped to the selected repository");
        seen.push(`${number}:${q.get("preflight") ?? "preview"}`);
        if (number === 27) { started(); await pending; }
        return route.fulfill({ json: { repo: "acme/api", number, files: 2, branch: "main", base, head,
          ...(q.get("preflight") === "1" && q.get("head") === head && q.get("base") === base ?
            { preflight: { ready: true, missing_tools: [], docker_daemon: "running" } } : {}) } });
      });
      const number = page.getByLabel("Open pull request number");
      ok(await number.inputValue() === "27" && !seen.length, "opening the selected PR does not run a preview");
      await number.press("Enter");
      await inFlight;
      ok(await number.evaluate((el: Element) => el === document.activeElement), "Enter in the number field keeps the keyboard there while the preview is read");
      await page.evaluate(() => { location.hash = "#repo/acme%2Fapi/checks?pr=28"; });
      await page.waitForFunction(() => document.querySelector<HTMLInputElement>('[data-testid="verify-setup"] input')?.value === "28");
      release();
      await page.getByRole("button", { name: "Preview pull request" }).press("Enter");
      await page.getByRole("button", { name: "Recheck revisions for local verification" }).press("Enter");
      await page.getByText(/loki verify-pr .*--expect-head/).waitFor();
      const pageText = await text(page);
      ok(pageText.includes("/pull/28") && !pageText.includes("/pull/27") && pageText.includes("This preview records no verification result."),
        "only the current explicit PR and pinned local preflight produce a command");
      allowed = false;
      await page.getByRole("region", { name: "Loki verify on pull requests" }).getByRole("button", { name: "Refresh" }).press("Enter");
      await page.getByText(vs.NOT_HERE, { exact: false }).waitFor();
      ok(await page.getByRole("button", { name: "Preview pull request" }).count() === 0 && !(await text(page)).includes("--expect-head"),
        "refused workflow read removes previous command and preview control");
      ok(seen.join(",") === "27:preview,28:preview,28:1", "all three reads were explicit, with no request for a superseded recheck");
    } finally { release(); await page.context().close(); }
  });
  await leg("U3retry setup can recover exactly once per preview, and a stale or missing answer cannot produce a command", async () => {
    const { page } = await open("?p=repo&repo=acme%2Fapi#repo/acme%2Fapi/checks?pr=27");
    const head = "a".repeat(40), base = "b".repeat(40);
    const preview = page.getByRole("button", { name: "Preview pull request" });
    const retry = page.getByRole("button", { name: "Retry local setup and recheck revisions" });
    let result = "", calls = 0, invalid = false;
    try {
      await page.route("**/v1/verify-pr/preview**", (r: any) => {
        const q = new URL(r.request().url()).searchParams;
        const pinned = calls++ % 3 !== 0, ready = result !== "blocked";
        if (r.request().method() !== "GET" || q.get("repo") !== "acme/api" || q.get("pr") !== "27" ||
            (pinned ? q.get("head") !== head || q.get("base") !== base || q.get("preflight") !== "1" :
              q.has("head") || q.has("base") || q.has("preflight"))) invalid = true;
        return r.fulfill({ contentType: "application/json", body: JSON.stringify({ repo: "acme/api", number: 27,
          files: 2, branch: "main", head, base: result === "moved" ? "c".repeat(40) : base,
          preflight: !pinned || result === "missing" ? undefined :
            { ready, missing_tools: [], docker_daemon: ready ? "running" : "unreachable" } }) });
      });
      for (const outcome of ["blocked", "moved", "missing", "running"]) {
        result = "blocked";
        await preview.click();
        await page.getByRole("button", { name: "Recheck revisions for local verification" }).click();
        await retry.waitFor({ timeout: 3000 });
        ok((await text(page)).includes(head) && (await text(page)).includes(base) && !(await text(page)).includes("--expect-head"), "retain both pins while blocked");
        result = outcome;
        await retry.click();
        if (outcome === "running") {
          await page.getByText(/loki verify-pr .*--expect-head/).waitFor({ timeout: 3000 });
          ok((await text(page)).includes("--expect-head " + head + " --expect-base " + base), "pinned command after recovery");
        } else {
          await page.locator('[data-testid="verify-setup"] form [role="alert"]').waitFor({ timeout: 3000 });
          ok(await retry.count() === 0 && !(await text(page)).includes("--expect-head"), "fresh preview required for " + outcome);
        }
      }
      ok(calls === 12 && !invalid, "only explicit reads of the selected revisions");
    } finally { await page.context().close(); }
  });
  await leg("U3c in the browser: after the GitHub link was opened, coming back to the page reads again until the file is there; before that, and after, it does not", async () => {
    let there = false;
    const { page, asked } = await open("?p=repo&repo=acme%2Fapi", { answer: () => [200, setup(there ? { installed: { version: "11.250.0" } } : {})] });
    const reads = (): number => asked.filter((a) => a.startsWith("/v1/verify-pr/setup")).length, back = async (): Promise<void> => { await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await page.waitForLoadState("networkidle"); await page.waitForTimeout(100); };
    await back(); ok(reads() === 1, `read again with no link opened: ${reads()}`);
    await page.context().route("https://github.com/**", (r: any) => r.fulfill({ contentType: "text/html", body: "GitHub" }));
    const tab = page.context().waitForEvent("page"); await page.getByRole("button", { name: "Turn on" }).click(); await page.getByRole("link", { name: "Open GitHub with the file filled in" }).click(); await (await tab).close();
    await page.waitForTimeout(5_200); // what was read under 5 seconds ago is not read again (lib/touch.ts STALE_MS)
    await back(); ok(reads() >= 2 && (await text(page)).includes("does not run the check yet"), `no read on coming back: ${reads()}`);
    there = true; await page.waitForTimeout(5_200); await back(); await page.getByText("The file is on main. It uses loki-mode 11.250.0.").waitFor({ timeout: 3000 });
    const n = reads(); await back(); ok(reads() === n, "still reads on every focus after the file is there");
    await page.context().close();
  });
  await leg("U3d in the browser: a repository with the longer file is offered the longer file, until the person clears the box", async () => {
    const { page } = await open("?p=repo&repo=acme%2Fapi", { answer: () => [200, setup({ installed: { version: "11.249.0", no_action: true, runs_on: "ubuntu-latest", require_verified: false } })] });
    await page.getByRole("button", { name: "Update the file" }).click(); const box = page.getByRole("checkbox", { name: "My organisation allows only its own actions" });
    ok(await box.isChecked() && (await page.locator(".lk-panel pre.lk-code").textContent()) === file_no_action, "the update offers the short file");
    await box.uncheck(); ok((await page.locator(".lk-panel pre.lk-code").textContent()) === file, "the box does not change the file");
    await page.context().close();
  });
  await leg("U3e in the browser: Enter on Refresh keeps the focus on Refresh while it reads, and a second press then asks nothing", async () => {
    const { page, asked } = await open("?p=repo&repo=acme%2Fapi"), btn = page.getByRole("region", { name: "Loki verify on pull requests" }).getByRole("button", { name: /Refresh|Reading/ });
    let go: () => void = noop; const held = new Promise<void>((r) => { go = r; });
    await page.route("**/v1/verify-pr/setup**", async (r: any) => { asked.push("HELD"); await held; await r.fulfill({ contentType: "application/json", body: JSON.stringify(setup()) }); });
    await btn.focus(); await page.keyboard.press("Enter"); await page.getByRole("button", { name: "Reading" }).waitFor({ timeout: 3000 });
    const at = (): Promise<string> => page.evaluate(() => /Refresh|Reading/.test(document.activeElement?.textContent ?? "") && document.activeElement?.tagName === "BUTTON" ? "refresh" : document.activeElement?.tagName ?? "none");
    ok((await at()) === "refresh", `while reading the focus is on ${await at()}`); await page.keyboard.press("Enter"); go();
    await page.getByRole("button", { name: "Refresh", exact: true }).first().waitFor({ timeout: 3000 }); ok((await at()) === "refresh", `after reading the focus is on ${await at()}`);
    ok(asked.filter((a) => a === "HELD").length === 1, "the second press asked GitHub again");
    await page.context().close();
  });
  const LONG = `${"o".repeat(39)}/${"n".repeat(79)}`; // as long as GitHub allows an owner, and a long name
  const PAGES: [string, string, (() => [number, unknown])?][] = [["setup", "?p=repo&repo=acme%2Fapi"], ["on", "?p=repo&repo=acme%2Fapi", () => [200, setup({ installed: { version: "11.249.0" }, fit: null })]], ["error", "?p=repo&repo=acme%2Fapi", () => [502, { error: "The GitHub CLI (gh) is not signed in, or its sign-in has expired. Run gh auth login, then refresh." }]], ["start", "?p=start&repo=acme%2Fapi"], ["connect", "?p=connect"],
    ["long", "?p=repo&repo=acme%2Fapi", () => [200, setup({ default_branch: "b".repeat(120) })]], ["long-on", "?p=repo&repo=acme%2Fapi", () => [200, setup({ default_branch: "b".repeat(120), installed: { version: "11.249.0" } })]], ["none", "?p=repo&repo=acme%2Fapi", () => [200, setup({ fit: fitLines(ROOT, ["README.md"]) })]], ["start-long", `?p=start&repo=${encodeURIComponent(LONG)}`]];
  for (const w of [1280, 375]) await leg(`U6 at ${w} px, light and dark: no page scrolls sideways, and axe-core (WCAG A and AA) finds nothing in the new cards`, async () => {
    const wrong: string[] = [];
    for (const [name, q, answer] of PAGES) for (const dark of [false, true]) {
      const { page } = await open(q, { w, dark, answer });
      const more = page.getByRole("button", { name: /^(Turn on|Update the file|Replace the file|What leaves this Hub, and how to run it)$/ }); if (await more.count()) await more.first().click(); // the panel with the file
      await page.evaluate(() => { for (const d of document.querySelectorAll("details")) d.open = true; });
      if (SHOTS) { await page.addStyleTag({ content: "html,body,#root,.main{height:auto!important;overflow:visible!important}#view,.page{overflow:visible!important}" }); await page.screenshot({ path: join(SHOTS, `${name}-${w}-${dark ? "dark" : "light"}.png`), fullPage: true }); }
      const wide = await page.evaluate(() => [document.documentElement, ...document.querySelectorAll("#root,.lk-page,.lk-view,.lk-scroll")].some((e) => e.scrollWidth > e.clientWidth + 1));
      if (wide) wrong.push(`${name} ${dark ? "dark" : "light"} scrolls sideways`);
      const spills = await page.evaluate(() => [...document.querySelectorAll(".lk-btn")].filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent!.slice(0, 40)));
      for (const s of spills) wrong.push(`${name}: the button "${s}" does not hold its text`);
      await page.evaluate(axe);
      const found = await page.evaluate(async () => { const at = document.querySelector('[data-testid="verify-setup"],#net-details,.lk-home'); const r = await (window as any).axe.run(at, { runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] }); return r.violations.map((v: any) => `${v.id} ${v.nodes.slice(0, 3).map((x: any) => x.target.join(" ")).join(", ")}`); });
      for (const f of found) wrong.push(`${name} ${dark ? "dark" : "light"}: ${f}`);
      await page.context().close();
    }
    ok(wrong.length === 0, wrong.join("; "));
  });
} catch (e) { console.log(`FAIL the browser legs stopped: ${String((e as Error)?.message ?? e).replace(/\s+/g, " ").slice(0, 600)}`); } finally { await b.close(); }
