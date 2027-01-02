#!/usr/bin/env bash
# The dashboard UI (packages/control-plane/ui): its view logic, the Start route its New work dialog posts to (with a spawn stub, never a real
# run), and that it type-checks and builds from source into a scratch directory (the committed tree's ui/dist is never touched).
# New file: no existing tests/min file owns the dashboard UI; the CP server itself has no test here either.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. ui/src/lib/model.ts bucket(): drop the `blocked.has` line, the "holding a question" leg must fail.
#   2. ui/src/lib/model.ts money(): return "$0.00" for a null cost, the unpriced leg must fail.
#   3. ui/src/components/Montrics.tsx: add the text "Sample data", the no-sample-data leg must fail.
#   4. server/spawn.ts planStart(): drop `...roleArgs` from the flags, the roles and check legs must fail.
#   5. server/app.ts detail(): drop `code: "run_not_found"`, the run-not-found leg must fail (#744).
#   6. ui/src/api.ts explainHttp(): return the out-of-date sentence when versions match, the uncoded-404 leg must fail (#744).
#   #746 (each fails its leg, run 2026-11-29): firstSentence splits on any period (C1); questionOf falls back to details.slice(0, 200) (C2);
#   app.ts answer route ignores decide (C3); answer.ts keeps the decide marker on a typed write (C3); hold_labels.ts gives an unknown line a fixed
#   sentence (C4); hold_labels.ts ignores the verdict in the tag (C4); QuestionCard renders details in the summary paragraph (C5); sentLine always
#   returns the success line (C6).
#   5. server/routes/service.ts: drop the not-supervised (409) check, the "each guard refuses in order" leg must fail.
#   6. server/routes/service.ts: drop originOk and the same-host rule, the same leg must fail.
#   Tenancy (lane A4, fixtures/control-tenancy.ts and the loki enterprise legs below; each committed first, then reverted by file): P1 to P24,
#   listed in fixtures/control-tenancy.ts.
#   F2 #760 (display label; each turned its leg red on the final F2 commit): model.ts labelOf returns the verdict (chip leg); tone gives
#   "bad" for TESTED (chip leg); runs.ts displayFor ignores pre_red_checks in hold_labels.ts displayFactsOf (the FireLater#101 leg
#   reads NOT PROVEN, 2 checks fail).
#   Work queue (lane B1, fixtures/control-queue.ts and the two-process proof below; plants listed in fixtures/control-queue.ts).
#   Hub wiring (fixtures/control-ui.ts "hub wiring" legs, run 2026-12-09 on rel-hub-final after commit 87d7cdf43, each turned only its own leg red):
#   api.ts postDecision drops the note (H1); CheckItems.tsx canReady ignores all_fair (H2); api.ts postSteer sends { message } (H3); api.ts
#   previewContract spreads options into the body, which the contract route refuses (H4); previewContract always sends repo (H5); Runners.tsx
#   canForget ignores the gone state (H6).
#   New work repository (after commit ebbca65aa): data.ts startChoices sends the origin name as the value (R1); StartBox.tsx initialRepo keeps a
#   requested repository with no checkout (R2). Each turned the "New work's default repository" leg red.
#   Release B promise list and stage reasons (legs written, not run; the founder deferred suites to the final pass): runs.ts promiseView: read only
#   stage.completed for the plan (the skipped row reads null) (B-P1); drop the intake-promise judge-event fallback (the cut row reads null) (B-P2);
#   detail.ts skippedSay: drop the why (the line names the stage alone) (B-P3); skippedWhy: take the first member's reason instead of the plan's (the
#   strip row reads the Wall's default reason) (B-P4).
#   Hub fix release, Needs you cards (leg written, not run; the founder deferred suites to the final pass): NeedsYou.tsx stops drawing need.steps (C1);
#   NeedsYou.tsx draws the Odd.record chip through the label chip, so the label changes (C2); NeedsYou.tsx drops need.app (C3); Shell.tsx draws the Start
#   pill when canStart is false (C4); lib/data.ts useAct no longer calls pulse() (C5); styles/parts.css puts the phone badge back over the icon (C6).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
CP="$ROOT/packages/control-plane"
[ -d "$CP/node_modules" ] || { echo "control-ui: run 'bun install --cwd loki-ts --frozen-lockfile' first (it installs packages/control-plane)" >&2; exit 2; }
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] || [ -n "${LOKI_OFFLINE_DEPENDENCIES_ROOT:-}" ]; then
    for tool in tsc vite; do
        [ -x "$CP/ui/node_modules/.bin/$tool" ] || { echo "control-ui: missing pinned local UI executable: $tool" >&2; exit 2; }
    done
    tsc=("$CP/ui/node_modules/.bin/tsc")
    vite=("$CP/ui/node_modules/.bin/vite")
else
    [ -d "$CP/ui/node_modules" ] || (cd "$CP/ui" && bun install --frozen-lockfile >/dev/null 2>&1) || { echo "control-ui: bun install failed in packages/control-plane/ui" >&2; exit 2; }
    tsc=(bunx tsc)
    vite=(bunx vite)
fi

echo "TEST: dashboard UI logic, Start route, build"

# The build comes first: the frame legs (D1, D3, D8) open it in a real browser engine.
out="$(cd "$CP/ui" && "${tsc[@]}" --noEmit 2>&1)" && ok "the UI type-checks" || bad "UI tsc errors: $(head -3 <<< "$out" | tr '\n' ' ')"
out="$(cd "$CP/ui" && "${vite[@]}" build --outDir "$T/dist" --emptyOutDir 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -s "$T/dist/index.html" ] && ok "the UI builds into a scratch directory" || bad "vite build failed: $(tail -3 <<< "$out" | tr '\n' ' ')"

res="$(LOKI_UI_DIST="$T/dist" bun "$ROOT/tests/min/fixtures/control-ui.ts" "$ROOT" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; SKIP*) echo "$l" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

if grep -rqiE "sample data|loki-factory-v7" "$CP/ui/src" "$T/dist" 2>/dev/null; then bad "sample data text found in the UI source or build"; else ok "no sample data text in the UI"; fi
if grep -rqE "fonts.googleapis|cdn\." "$T/dist" 2>/dev/null; then bad "the build loads a remote font or script"; else ok "the build loads nothing remote"; fi

# ---- The look of the Hub (ui-rule.md rule 8): the style guard and the word guard. Static: they read the source, so no browser and no server. ----
# Every ceiling is what holds today; lane Z lowers it as pages move to the parts, and never raises it. The font sizes computed on a page (at most six) and the visible
# text of a rendered page need a browser: they are legs of fixtures/control-ui.ts (lane T), not of this file.
# Planted defects (each reverted): a hex colour or `border-radius:12px` in styles/parts.css (style guard); `box-shadow:0 4px 8px var(--fg)` in styles/parts.css; a `style={{ color: "red" }}`
# added to a component (inline ceiling); the words "Roll back" added to a button (word guard); styles.css put back (the one stylesheet is gone).
mkdir -p "$T/guard"
cat > "$T/guard/guard.ts" <<'GUARD'
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
const src = process.argv[2]!;
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
const files = walk(src), code = files.filter((f) => /\.tsx?$/.test(f)), sheets = files.filter((f) => f.endsWith(".css"));
const rel = (f: string): string => f.slice(src.length + 1);
const strip = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, "");
const out: string[] = [];
const check = (name: string, got: number, ceil: number, what: string): void => { out.push(`${got <= ceil ? "PASS" : "FAIL"} ${name}: ${got} of at most ${ceil}${got <= ceil ? "" : " " + what}`); };
// 1. the stylesheet of the old look is gone; the tokens are the one place a colour, a corner, a shadow and a font size are written
out.push(`${existsSync(join(src, "styles.css")) ? "FAIL" : "PASS"} style guard: styles.css is gone (tokens.css and parts.css hold the style)`);
out.push(`${existsSync(join(src, "styles", "old.css")) ? "FAIL" : "PASS"} style guard: old.css is gone (13.18.0), and does not come back`);
const loose = sheets.filter((f) => !f.endsWith("tokens.css")).map((f) => [rel(f), strip(readFileSync(f, "utf8"))] as const);
const hits = (re: RegExp): string[] => loose.flatMap(([n, t]) => [...t.matchAll(re)].map((m) => `${n}: ${m[0].slice(0, 50)}`));
const show = (l: string[]): string => l.slice(0, 3).join(" | ");
const hex = hits(/#[0-9a-fA-F]{3,8}\b/g).concat(hits(/rgba?\(/g));
check("style guard: hex or rgb colours outside tokens.css", hex.length, 0, show(hex));
const corner = hits(/border(?:-[a-z]+)*-radius\s*:[^;}]*[0-9.]+px/g).concat(hits(/999px/g));
check("style guard: corners in px, or 999px, outside tokens.css", corner.length, 0, show(corner));
const shadow = hits(/box-shadow\s*:\s*(?!none\b|var\(--shadow\)|inset\b)[^;}]+/g);
check("style guard: shadows other than none, var(--shadow) or an inset ring, outside tokens.css", shadow.length, 0, show(shadow));
const fonts = hits(/font-size\s*:\s*[0-9.]+px/g).concat(hits(/(?<![-\w])font\s*:[^;}]*?[0-9.]+px/g));
check("style guard: font sizes in px outside tokens.css", fonts.length, 0, show(fonts));
const gradient = hits(/(?<!mask-image:)(?:linear|repeating-linear|repeating-radial|conic)-gradient\(/g);
check("style guard: gradients outside the mask of a fade", gradient.length, 0, show(gradient));
// 2. no inline style in a component, other than a custom property that carries a number (a bar's width)
let inline = 0;
for (const f of code) for (const m of readFileSync(f, "utf8").matchAll(/style=\{\{\s*(\S{1,3})/g)) if (!/^["'`]?--/.test(m[1]!)) inline++;
check("style guard: inline style={{ in a component", inline, 178, "(a page's own style; lane Z takes it to 0)");
// 3. the size of the style: what it is today cannot grow back (the end state of 6.4 is tokens.css plus parts.css at 520 lines and 40,000 bytes)
const sz = (re: RegExp): { lines: number; bytes: number } => sheets.filter((f) => re.test(f)).reduce((a, f) => { const t = readFileSync(f, "utf8"); return { lines: a.lines + t.split("\n").length - 1, bytes: a.bytes + Buffer.byteLength(t) }; }, { lines: 0, bytes: 0 });
const tp = sz(/(tokens|parts)\.css$/);
check("style guard: stylesheets (the frame is drawn by the shared parts, so it has none of its own; seal.css is the seal, the label word and the fonts)", sheets.length, 4, sheets.map(rel).join(" "));
check("style guard: lines of tokens.css and parts.css (the end state is 520)", tp.lines, 520, "");
check("style guard: bytes of tokens.css and parts.css (44,000)", tp.bytes, 44000, "");
const units = hits(/(?<![\w.])[0-9.]+vh\b/g).concat(hits(/\(\s*hover\s*:\s*none\s*\)/g));
check("style guard: a vh unit or (hover:none) in a sheet (dvh, and the touch block)", units.length, 0, show(units));
const mine = code.filter((f) => rel(f) !== "lib/touch.ts").flatMap((f) => [/navigator\.clipboard|setInterval\([^\n]*\b(?:read|load|fetch|refresh|poll)\w*/gi, /setInterval\([^\n]*\b(?:get|hubGet|get[A-Z]\w*)\s*[(<]/g].flatMap((re) => [...strip(readFileSync(f, "utf8")).matchAll(re)].map((m) => `${rel(f)}: ${m[0].slice(0, 50)}`)));
const typed = code.flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => /<TextField[^\n]*label=(?:\{`|")Type /.test(l) && !l.includes('kind="code"')).map((l) => `${rel(f)}: ${l.trim().slice(0, 60)}`));
check("style guard: a word to type back that a phone keyboard would capitalise (kind=\"code\")", typed.length, 0, show(typed));
check("style guard: navigator.clipboard, or a setInterval that reads, outside lib/touch.ts (copyText, useLive)", mine.length, 0, show(mine));
// 4. the word guard: the plain words of 5.4, counted on the lines that show them: a string, a piece of a template or JSX text. A name in code, a comment, an import path and a
// string that is only a type are not read by a person. Record and the log (TraceTimeline, and its part in Run) keep the engine's words, and the parts page is in no build
const ts = (await import(join(src, "..", "node_modules", "typescript"))).default;
const shownIn = (f: string): string[] => {
  const sf = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS), at = new Map<number, string>();
  const add = (pos: number, text: string): void => text.split("\n").forEach((x, i) => { const n = sf.getLineAndCharacterOfPosition(pos).line + i; at.set(n, `${at.get(n) ?? ""}\u0001${x}`); });
  const walk = (n: any): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isLiteralTypeNode(n)) return;
    if (ts.isJsxText(n)) add(n.pos, n.text);
    else if (ts.isStringLiteralLike(n) || n.kind === ts.SyntaxKind.TemplateHead || n.kind === ts.SyntaxKind.TemplateMiddle || n.kind === ts.SyntaxKind.TemplateTail) add(n.getStart(sf), n.text);
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return [...at.values()];
};
const lines = code.filter((f) => !/(Record|TraceTimeline|Run)\.tsx$/.test(f) && !rel(f).startsWith("dev/")).flatMap(shownIn);
const count = (w: string): number => lines.filter((l) => l.toLowerCase().includes(w.toLowerCase())).length;
const banned: Record<string, number> = {"Hand in work": 1, "New work": 7, "Start work": 7, "Roll back": 0, "Take it back": 1, "Take back live": 0, "stand-in": 10, "heartbeat": 1, "last heard from": 0, "runner identity": 2, "dirty tracked tree": 0, "service:hub-token": 0, "Waiting on people": 0, "preflight": 6};
const total = Object.keys(banned).reduce((a, w) => a + count(w), 0);
for (const [w, c] of Object.entries(banned)) check(`word guard: "${w}" on a line of visible source`, count(w), c, "(say what 5.4 says; lane Z takes it to 0)");
check("word guard: LOKI_ names on a line of a page (the variable name belongs in a set-up panel)", count("LOKI_"), 7, "");
check("word guard: the word terminal on a line of a page", count("terminal"), 16, "");
out.push(`INFO banned phrases on a line today: ${total}`);
console.log(out.join("\n"));
GUARD

res="$(bun "$T/guard/guard.ts" "$CP/ui/src" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "${l#PASS }" ;; FAIL\ *) bad "${l#FAIL }" ;; INFO*) echo "$l" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "the style guard printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- One read layer and one poller (ui/src/api.ts get, lib/touch.ts poller): pure legs with a stand-in fetch and a clock that only the leg moves ----
# Planted defects (each reverted): api.ts ask() starts a new read although one is on its way; write() no longer counts the write; send() sends no
# if-none-match; lib/touch.ts run() ignores busy; done() keeps gap at everyMs after a slow or failed read.
mkdir -p "$T/reads"
cat > "$T/reads/reads.ts" <<'READS'
import { join } from "node:path";
const store = (): unknown => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
Object.assign(globalThis, { localStorage: store(), sessionStorage: store() });
const ui = process.argv[2]!, api: any = await import(join(ui, "api.ts")), touch: any = await import(join(ui, "lib/touch.ts")), pages: any = await import(join(ui, "lib/pages.ts"));
type Sent = { path: string; method: string; tag: string | null; answer: (body: unknown, init?: ResponseInit) => void };
let sent: Sent[] = [];
globalThis.fetch = ((u: string, o: RequestInit = {}) => new Promise<Response>((res) => { sent.push({ path: u, method: o.method ?? "GET", tag: new Headers(o.headers).get("if-none-match"), answer: (body, init) => res(body === null ? new Response(null, init) : Response.json(body, init)) }); })) as typeof fetch;
const tick = (): Promise<unknown> => new Promise((r) => setTimeout(r, 5));
const eq = (a: unknown, b: unknown, w: string): void => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`); };
const leg = async (name: string, f: () => Promise<void>): Promise<void> => {
  sent = [];
  try { await Promise.race([f(), new Promise((_, no) => setTimeout(() => no(new Error("never settled")), 1000))]); console.log(`PASS ${name}`); }
  catch (e) { console.log(`FAIL ${name}: ${(e as Error).message}`); }
};
await leg("two readers of one path share one request and one promise (hubGet too)", async () => {
  const a = api.get("/v1/a"), b = api.get("/v1/a"), c = pages.hubGet("/v1/a");
  await tick(); eq([sent.length, a === b, a === c], [1, true, true], "shared");
  sent[0]!.answer({ n: 1 }); eq(await c, { n: 1 }, "answer");
});
await leg("a read after a write, or asked fresh, follows the one on its way", async () => {
  const before = api.get("/v1/b"); await tick();
  const w = api.sendJson("POST", "/v1/w", {}); await tick(); sent[1]!.answer({}); await w;
  const after = api.get("/v1/b"), again = api.get("/v1/b", { fresh: true }); await tick();
  eq([sent.length, after === again, after === before], [2, true, false], "queued, not beside it");
  sent[0]!.answer({ n: "old" }); eq(await before, { n: "old" }, "the first");
  await tick(); eq(sent.length, 3, "one more follows"); sent[2]!.answer({ n: "new" }); eq(await after, { n: "new" }, "after the write");
});
await leg("after a run event the readers of a path share one new read, never the one that began before it", async () => {
  const before = api.get("/v1/m"); await tick(); api.recordMoved();
  const a = api.get("/v1/m"), b = api.get("/v1/m"); eq([a === before, a === b], [false, true], "shared after the event");
  sent[0]!.answer({ n: "old" }); await before; await tick(); eq(sent.length, 2, "one more read"); sent[1]!.answer({ n: "new" }); eq(await a, { n: "new" }, "the answer");
});
await leg("a read with no answer fails in words after its time limit, and the next one starts anew", async () => {
  const e: any = await api.within(30, () => api.get("/v1/c")).then(() => null, (x: unknown) => x);
  eq([e?.status, e?.code, e?.message], [0, "timeout", "The Hub did not answer in 0.03 seconds."], "timeout");
  const next = api.get("/v1/c"); await tick(); eq(sent.length, 2, "a new request"); sent[1]!.answer({ n: 2 }); await next;
});
await leg("an ETag answers 304 from the kept body, and never for another sign-in", async () => {
  api.keepToken("one");
  let p = api.get("/v1/d"); await tick(); sent[0]!.answer({ n: 3 }, { headers: { etag: 'W/"x"' } }); await p;
  p = api.get("/v1/d"); await tick(); eq(sent[1]!.tag, 'W/"x"', "asked with the tag"); sent[1]!.answer(null, { status: 304 }); eq(await p, { n: 3 }, "kept body");
  api.keepToken("two"); p = api.get("/v1/d"); await tick(); eq(sent[2]!.tag, null, "another sign-in"); sent[2]!.answer({ n: 4 }); await p;
  api.keepToken("one"); p = api.get("/v1/d"); await tick(); eq(sent[3]!.tag, null, "kept answers went with the switch"); sent[3]!.answer({ n: 5 }); await p;
  api.dropToken();
});
const clock = () => {
  let at = 0, hidden = false; let due: { at: number; f: () => void } | null = null;
  return { now: () => at, set: (f: () => void, ms: number) => (due = { at: at + ms, f }), clear: (t: unknown) => { if (t === due) due = null; }, hidden: () => hidden,
    hide: (h: boolean) => { hidden = h; }, wait: (): number | null => (due ? due.at - at : null), pass: (ms: number) => { at += ms; if (due && due.at <= at) { const f = due.f; due = null; f(); } } };
};
const held = () => { const asked: { ok: () => void; no: () => void }[] = []; return { asked, read: () => new Promise<void>((res, rej) => { asked.push({ ok: () => res(), no: () => rej(new Error("x")) }); }) }; };
await leg("a poll whose read never settles starts no second read", async () => {
  const c = clock(), h = held(), p = touch.poller(h.read, 3000, c);
  p.run(); p.start(); for (let i = 0; i < 100; i++) { c.pass(3000); p.run(); }
  eq([h.asked.length, c.wait()], [1, null], "one read, no timer");
});
await leg("a poll waits twice a slow answer, doubles after a failure up to a minute, and resets after a quick one", async () => {
  const c = clock(), h = held(), p = touch.poller(h.read, 3000, c);
  const next = async (took: number, ok: boolean): Promise<number | null> => { c.pass(took); h.asked.at(-1)![ok ? "ok" : "no"](); await tick(); const w = c.wait(); c.pass(w ?? 0); return w; };
  p.run(); p.start();
  const got = [await next(100, true), await next(4000, true), await next(100, false), await next(100, false), await next(100, false), await next(100, false), await next(100, false), await next(100, true)];
  eq(got, [3000, 8000, 16000, 32000, 60000, 60000, 60000, 3000], "waits");
  eq(h.asked.length, 9, "one read per wait");
});
await leg("a hidden page sets no next read", async () => {
  const c = clock(), h = held(), p = touch.poller(h.read, 3000, c);
  p.run(); p.start(); c.hide(true); h.asked[0]!.ok(); await tick(); eq(c.wait(), null, "no timer");
});
process.exit(0);
READS
res="$(bun "$T/reads/reads.ts" "$CP/ui/src" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "reads: ${l#PASS }" ;; FAIL\ *) bad "reads: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "reads driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- Control Plane tenancy (lane A4; on by default since #991): driver tests/min/fixtures/control-tenancy.ts, in-process, nothing bound or spawned ----
echo "TEST: control plane tenancy (organisations, roles, scoped tokens)"
mkdir -p "$T/tenancy"
ingest_leg='review 3 decision: no scoped token may ingest (refused at the scope check before the body is read), write a change event, read /v1/changes or import; ingest cannot be minted; the source commands are gone'
refusal_leg='review 2: a previously valid scoped token fails closed with the tenancy tables gone'
owner_ingest_leg='missing tenancy: only a fresh machine-owner start can create an isolated run and Change'
sqlite_legs=(migration-991 migration-order)
res="$(env -u LOKI_TEST_PG bun "$ROOT/tests/min/fixtures/control-tenancy.ts" "$ROOT" "$T/tenancy" 2>&1)"
tenancy_rc=$?
sqlite_coverage=false
if [ "$(grep -Fxc "PASS $refusal_leg" <<< "$res")" = 1 ] &&
    [ "$(grep -Fxc "PASS $owner_ingest_leg" <<< "$res")" = 1 ] &&
    [ "$(grep '^SQLITE_VERIFIED ' <<< "$res")" = "$(printf 'SQLITE_VERIFIED %s\n' "${sqlite_legs[@]}")" ]; then
    sqlite_coverage=true
else
    bad "tenancy: missing or repeated SQLite coverage or scoped refusal"
fi
sqlite_ingest=false
if [ "$(grep -Fxc "PASS $ingest_leg" <<< "$res")" = 1 ] && ! grep -Fq "FAIL $ingest_leg:" <<< "$res"; then
    sqlite_ingest=true
else
    bad "tenancy: missing, repeated or failed SQLite scoped ingest decision"
fi
tenancy_summaries=0
while IFS= read -r l; do
    case "$l" in
        PASS\ *) ok "tenancy: ${l#PASS }" ;;
        FAIL\ *) bad "tenancy: ${l#FAIL }" ;;
        ENTERPRISE_TENANCY\ *) printf '%s\n' "$l"; tenancy_summaries=$((tenancy_summaries + 1)) ;;
    esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "tenancy driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
[ "$tenancy_rc" -eq 0 ] || bad "tenancy driver exited $tenancy_rc"
if [ "${LOKI_ENTERPRISE_SIMULATION:-}" = 1 ] && [ "$tenancy_summaries" -ne 1 ]; then
    bad "enterprise tenancy summary count was $tenancy_summaries"
fi

# `loki enterprise` writes the store through `loki control tenancy`; LOKI_TENANCY=0 turns organisations off and both refuse.
ent() { (cd "$T" && env HOME="$T/home" LOKI_CONTROL=0 LOKI_CONTROL_DB="$T/tenancy/cli.db" "$@" </dev/null 2>&1); }
for how in "bash $ROOT/autonomy/loki enterprise" "bun $ROOT/loki-ts/src/cli.ts control tenancy"; do
    # shellcheck disable=SC2086
    ct="$(ent env LOKI_TENANCY=0 $how org create sneaky)"; ct_rc=$?
    [ "$ct_rc" = 2 ] && grep -q 'LOKI_TENANCY=0' <<< "$ct" && [ ! -e "$T/tenancy/cli.db" ] \
        && ok "organisations off: ${how##*/} refuses (exit 2, names LOKI_TENANCY) and writes no store" || bad "organisations off: $how rc $ct_rc: $(head -c 300 <<< "$ct")"
done
ent bun "$ROOT/loki-ts/src/cli.ts" control tenancy >/dev/null; na_rc=$?
ent bun "$ROOT/loki-ts/src/cli.ts" control tenancy help >/dev/null; nh_rc=$?
[ "$na_rc" = 2 ] && [ "$nh_rc" = 0 ] && ok "loki control tenancy with no command exits 2; help exits 0" || bad "control tenancy no-command rc $na_rc, help rc $nh_rc"
L() { ent bash "$ROOT/autonomy/loki" enterprise "$@"; }
s1="$(L org create acme --name Acme)"; s2="$(L org repos acme --add acme/api)"; s3="$(L user create alice)"; s4="$(L member add acme alice --role member)"
to="$(L token generate laptop --org acme --user alice -e 30)"; t_rc=$?
tok="$(grep -oE 'lkt_[0-9a-f]{12}_[A-Za-z0-9_-]{43}' <<< "$to" | head -1)"
[ "$t_rc" = 0 ] && [ -n "$tok" ] && grep -q 'shown only once' <<< "$to" && grep -q 'Expires:' <<< "$to" && [ ! -e "$T/home/.loki/dashboard/tokens.json" ] \
    && ok "by default: org, user, member and token create go to the store; the token is printed once; no tokens.json" || bad "tenancy CLI: rc $t_rc, $s1 / $s2 / $s3 / $s4 / $(head -c 300 <<< "$to")"
if [ -n "$tok" ]; then
    stored="$(python3 -I -c 'import sqlite3,sys,hashlib; c=sqlite3.connect(sys.argv[1]); h=c.execute("select secret_sha256 from api_tokens where name=?",("laptop",)).fetchone()[0]; print("hash-only" if h==hashlib.sha256(sys.argv[2][17:].encode()).hexdigest() else "other")' "$T/tenancy/cli.db" "$tok" 2>&1)"
    sec="${tok:17}"  # after lkt_<12 hex id>_ (the base64url secret may itself hold an underscore)
    if [ "$stored" = "hash-only" ] && ! grep -qF "$sec" "$T/tenancy/cli.db" "$T/tenancy/cli.db-wal" 2>/dev/null; then ok "the store holds only the sha256 of the secret, never the token"; else bad "token storage: $stored"; fi
    tl="$(L token list)"; ta="$(L token list --include-revoked --json)"
    if grep -q 'laptop' <<< "$tl" && ! grep -qF "$sec" <<< "$tl$ta" && ! grep -q 'secret_sha256' <<< "$ta"; then ok "token list shows the token without its secret or hash"; else bad "token list: $(head -c 300 <<< "$tl")"; fi
    rv="$(L token revoke laptop)"; tl2="$(L token list)"; ta2="$(L token list --include-revoked)"; dl="$(L token delete laptop)"; d_rc=$?
    grep -q '^Revoked' <<< "$rv" && ! grep -q 'laptop' <<< "$tl2" && grep -q 'REVOKED. laptop' <<< "$ta2" && [ "$d_rc" = 2 ] \
        && ok "token revoke keeps the record (listed with --include-revoked), and delete is refused" || bad "revoke: $rv / $tl2 / $ta2 / delete rc $d_rc"
fi
cr="$(ent bash "$ROOT/autonomy/loki" control tenancy token revoke no-such-token)"; cr_rc=$?
cl="$(ent bash "$ROOT/autonomy/loki" control tenancy org list)"; cl_rc=$?
[ "$cr_rc" = 1 ] && grep -q 'no token no-such-token' <<< "$cr" && [ "$cl_rc" = 0 ] && grep -q '^acme' <<< "$cl" \
    && ok "LOKI_CONTROL=0: loki control tenancy still runs; a revoke of an unknown token exits 1" || bad "control tenancy under LOKI_CONTROL=0: revoke rc $cr_rc ($cr), list rc $cl_rc ($cl)"
st="$(ent bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
s0="$(ent env LOKI_TENANCY=0 bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
grep -q 'Tenancy: *Enabled' <<< "$st" && grep -q 'Owner Token:' <<< "$st" && grep -q 'Tenancy: *Off' <<< "$s0" \
    && ok "loki enterprise status says organisations are on by default, and off with LOKI_TENANCY=0" || bad "status on: $(head -c 200 <<< "$st") / off: $(head -c 300 <<< "$s0")"
th1="$(ent bash "$ROOT/autonomy/loki" enterprise --help | sed 's/\x1b\[[0-9;]*m//g')"
! grep -qE 'LOKI_ENTERPRISE_AUTH=true|requires LOKI_ENTERPRISE_AUTH|LOKI_OIDC_ISSUER=https|tokens\.json' <<< "$st$th1" && grep -q 'org|user|member|team <cmd>' <<< "$th1" \
    && ok "truth fix: enterprise status and --help never say LOKI_ENTERPRISE_AUTH gives token auth, and name no token file nothing reads" || bad "enterprise status/help: $(head -c 300 <<< "$st$th1")"
agree=1; for v in 1 true yes 0 false FALSE False off oFf; do
    ts="$(env LOKI_TENANCY="$v" bun -e 'const m = await import(process.argv[1]); console.log(m.tenancyOn(process.env) ? "on" : "off")' "$ROOT/packages/control-plane/src/db/tenancy.ts" 2>&1)"
    bs="$(ent env LOKI_TENANCY="$v" bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g' | grep -q 'Tenancy: *Enabled' && echo on || echo off)"
    [ "$ts" = "$bs" ] || { agree=0; bad "LOKI_TENANCY=$v: TypeScript $ts, bash $bs"; }
done
[ "$agree" = 1 ] && ok "LOKI_TENANCY means the same in TypeScript and bash for 1 true yes 0 false FALSE False off oFf"
so="$(ent env LOKI_OIDC_ISSUER=https://idp.example LOKI_OIDC_CLIENT_ID=x bash "$ROOT/autonomy/loki" enterprise status | sed 's/\x1b\[[0-9;]*m//g')"
grep -q 'LOKI_OIDC_\* / LOKI_ENTERPRISE_AUTH enable no login' <<< "$so" && grep -q 'sign-in show <org>' <<< "$so" && ! grep -q 'idp.example' <<< "$so" \
    && ok "truth fix: loki enterprise status says the old LOKI_OIDC_ names enable nothing, and names the command that does" || bad "status with OIDC set: $(head -c 400 <<< "$so")"
# ---- Signing in through an identity provider, roles and SCIM (#860): driver tests/min/fixtures/control-people.ts, two made-up providers in-process ----
echo "TEST: sign-in through an identity provider, roles and provisioning"
mkdir -p "$T/people"
res="$(bun "$ROOT/tests/min/fixtures/control-people.ts" "$ROOT" "$T/people" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "people: ${l#PASS }" ;; FAIL\ *) bad "people: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "people driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# Plant: drop `check` from the export|stream arm of cmd_audit; this leg fails.
ac="$(bash "$ROOT/autonomy/loki" audit check 2>&1 </dev/null)"
case "$ac" in *"Usage: loki audit check FILE"*) ok "loki audit check reaches the access statement check" ;; *) bad "loki audit check gave: $ac" ;; esac

# ---- The audit export, its stream to a security team's system and spend caps (#850, #861, #862): driver tests/min/fixtures/control-audit.ts, in-process ----
echo "TEST: audit export, audit streams and spend caps"
mkdir -p "$T/audit"
res="$(bun "$ROOT/tests/min/fixtures/control-audit.ts" "$ROOT" "$T/audit" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "audit: ${l#PASS }" ;; FAIL\ *) bad "audit: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "audit driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# The way a person meets a cap and what their run records (#862, #850): a real Hub on a free port and the real command with the stub provider.
echo "TEST: a start held to an admin's cap, and what the run then records about its start"
_min_check_job_control || exit 2
CR="$T/capped"; FIX="$ROOT/tests/min/fixtures/e2e"; CTOK="cap-suite-$$-$RANDOM"
cp -R "$FIX/repo" "$CR"; git -C "$CR" init -q -b main; git -C "$CR" config user.name cap; git -C "$CR" config user.email cap@example.invalid
git -C "$CR" add calc.ts calc.test.ts bunfig.toml; git -C "$CR" commit -q -m base; git -C "$CR" remote add origin https://github.com/acme/capped.git
(cd "$T/audit" && exec env LOKI_CONTROL_TOKEN="$CTOK" LOKI_CONTROL_DB="$T/audit/hub.db" PORT=0 bun "$CP/src/server/serve.ts" >"$T/audit/hub.log" 2>&1) & cap_pid=$!
trap '_min_signal_job "$cap_pid"; _min_cleanup' EXIT
i=0; while [ $i -lt 100 ] && ! grep -q 'listening on' "$T/audit/hub.log" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
CURL="$(sed -n 's/^loki-control listening on \(http:[^ ]*\)/\1/p' "$T/audit/hub.log" | head -1 | sed 's:/*$::')"
cap_run() { (cd "$CR" && env LOKI_CONTROL=1 LOKI_CONTROL_AUTOSTART=0 LOKI_CONTROL_URL="$CURL" LOKI_CONTROL_TOKEN="$CTOK" LOKI_ACTOR=mia LOKI_CLAUDE_CLI="$FIX/bin/claude" LOKI_E10_INVOKER=cli \
    PATH="$FIX/bin:$PATH" E2E_STUB_MODE=good bash "$ROOT/bin/loki" "add a multiply(a, b) function to calc.ts" --no-pr </dev/null 2>&1); }
hub_cap() { curl -s -o /dev/null -w '%{http_code}' -X PUT -H "authorization: Bearer $CTOK" -H 'content-type: application/json' --data "{\"scope\":\"person\",\"subject\":\"mia\",\"usd\":$1}" "$CURL/v1/org/caps"; }
c0="$(hub_cap 0)"; co="$(cap_run)"; c_rc=$?
[ "$c0" = 200 ] && [ "$c_rc" = 3 ] && grep -q 'run not started: mia has spent \$0.00 of the \$0.00 a month an admin of main allows' <<< "$co" && [ -z "$(ls "$CR/.loki/runs" 2>/dev/null | grep '^e10-')" ] \
    && ok "a start over the cap exits 3 with one line and starts nothing" || bad "over the cap: put $c0, rc $c_rc: $(tail -c 400 <<< "$co")"
c1="$(hub_cap 500)"; co="$(cap_run)"
i=0; while [ $i -lt 50 ] && ! curl -s -H "authorization: Bearer $CTOK" "$CURL/v1/audit/export" | grep -q '"action":"run.end"'; do sleep 0.2; i=$((i + 1)); done
ce="$(env LOKI_CONTROL=0 LOKI_CONTROL_URL="$CURL" LOKI_CONTROL_TOKEN="$CTOK" bash "$ROOT/autonomy/loki" audit export 2>&1 | grep '"action":"run.start"')"
[ "$c1" = 200 ] && grep -q '"actor":"mia"' <<< "$ce" && grep -q '"session":"ci"' <<< "$ce" && grep -q '"trigger":"ci"' <<< "$ce" && grep -q '"login_kind":"subscription"' <<< "$ce" \
    && ok "raised, the run goes, and loki audit export names who started it, how, and the kind of login" || bad "raised: put $c1: $ce / $(tail -c 300 <<< "$co")"
_min_signal_job "$cap_pid"; _min_reap_stopped "$cap_pid" || exit 1; trap _min_cleanup EXIT

# ---- Loki Hub server routes (/v1/work, /v1/runners, checks, merge): driver tests/min/fixtures/control-hub.ts, in-process, scratch git repos ----
echo "TEST: control plane Hub routes (work grouping, hidden rule, checks and diff, merge, runners, tenancy)"
mkdir -p "$T/hub"
res="$(env HOME="$T/hub" bun "$ROOT/tests/min/fixtures/control-hub.ts" "$ROOT" "$T/hub" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "hub: ${l#PASS }" ;; FAIL\ *) bad "hub: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "hub driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

echo "TEST: what a change reaches on the work page"
mkdir -p "$T/reach"
res="$(env HOME="$T/reach" bun "$ROOT/tests/min/fixtures/hub-reach.ts" 2>&1)"; rc=$?
while IFS= read -r l; do
    case "$l" in ok\ *) ok "reach: ${l#ok }" ;; bad\ *) bad "reach: ${l#bad }" ;; esac
done <<< "$res"
[ "$rc" = 0 ] || bad "reach driver exit $rc: $(head -3 <<< "$res" | tr '\n' ' ')"

# ---- The Hub's own health (server/hub_health.ts): driver tests/min/fixtures/hub-health.ts, in-process ----
echo "TEST: control plane reports its own health"
mkdir -p "$T/hub-health/home"
res="$(env HOME="$T/hub-health/home" bun "$ROOT/tests/min/fixtures/hub-health.ts" "$ROOT" "$T/hub-health" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "hub health: ${l#PASS }" ;; FAIL\ *) bad "hub health: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "hub health driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- The incident card's steps: driver tests/min/fixtures/hub-incident-card.ts, static markup, nothing bound or spawned ----
mkdir -p "$T/incident-card"
res="$(env HOME="$T/incident-card" bun "$ROOT/tests/min/fixtures/hub-incident-card.ts" "$ROOT" 2>&1)" && ok "hub: the incident card draws the server's steps as one list" || bad "hub: incident card steps: $(head -3 <<< "$res" | tr '\n' ' ')"

# ---- Challenged readings and runbook proposals on the goal page: driver tests/min/fixtures/hub-goal-challenges.ts, static markup ----
mkdir -p "$T/goal-challenges"
res="$(env HOME="$T/goal-challenges" bun "$ROOT/tests/min/fixtures/hub-goal-challenges.ts" "$ROOT" 2>&1)" && ok "hub: the goal page draws challenges and runbook proposals, and a refused call offers no form" || bad "hub: goal challenges: $(head -3 <<< "$res" | tr '\n' ' ')"

# ---- What was watched after a deploy, on the Deploys screen: driver tests/min/fixtures/hub-live-numbers.ts, in-process ----
mkdir -p "$T/live-numbers/home" "$T/live-numbers/work"
res="$(env HOME="$T/live-numbers/home" bun "$ROOT/tests/min/fixtures/hub-live-numbers.ts" "$ROOT" "$T/live-numbers/work" 2>&1)" || bad "hub live numbers driver exited $?"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "live numbers: ${l#PASS }" ;; FAIL\ *) bad "live numbers: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "hub live numbers driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- Journey links, customer effect, timelines and tries on the Hub's screens: driver tests/min/fixtures/hub-results-screens.ts, a real store ----
mkdir -p "$T/results-screens/home"
res="$(env HOME="$T/results-screens/home" bun "$ROOT/tests/min/fixtures/hub-results-screens.ts" "$ROOT" "$T/results-screens" 2>&1)"; rs_rc=$?
[ "$rs_rc" = 0 ] || bad "results screens driver exited $rs_rc"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "results screens: ${l#PASS }" ;; FAIL\ *) bad "results screens: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "results screens driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- Hub decisions on a finished run (lane DECISIONS): driver tests/min/fixtures/control-decisions.ts, in-process, gh and push script stubbed ----
echo "TEST: control plane decisions (fair / not fair per holding item, mark ready)"
mkdir -p "$T/decisions/home"
# its own throwaway HOME: the B3 ready leg writes a machine record (~/.loki/repos) that no other block should see
decision_rc=0
res="$(env HOME="$T/decisions/home" bun "$ROOT/tests/min/fixtures/control-decisions.ts" "$ROOT" "$T/decisions" 2>&1)" || decision_rc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "decisions: ${l#PASS }" ;; FAIL\ *) bad "decisions: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "decisions driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

[ "$decision_rc" = 0 ] || bad "decisions driver exited $decision_rc"
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    decision_fails="$(grep -c '^FAIL ' <<< "$res" || true)"
    stale_refused=false
    unpinned_refused=false
    fresh_accepted=false
    interrupted=false
    [ "$(grep -Fxc 'PASS a new receipt makes the old decisions stale: all_fair false, ready refused again' <<< "$res" || true)" = 1 ] && stale_refused=true
    [ "$(grep -Fxc 'PASS the replacement receipt refuses both unpinned decision types' <<< "$res" || true)" = 1 ] && unpinned_refused=true
    [ "$(grep -Fxc 'PASS a fresh pinned dispute has its own resolution and a delayed duplicate cannot change it' <<< "$res" || true)" = 1 ] && fresh_accepted=true
    [ "$decision_rc" -lt 128 ] || interrupted=true
    printf 'ENTERPRISE_CONTROL_DECISIONS {"rc":%s,"fail_count":%s,"interrupted":%s,"stale_refused":%s,"unpinned_refused":%s,"fresh_accepted":%s}\n' \
        "$decision_rc" "$decision_fails" "$interrupted" "$stale_refused" "$unpinned_refused" "$fresh_accepted"
    [ "$decision_rc" = 0 ] && [ "$decision_fails" = 0 ] && [ "$stale_refused" = true ] &&
        [ "$unpinned_refused" = true ] && [ "$fresh_accepted" = true ] ||
        bad "decisions driver did not complete the replacement receipt checks"
fi

# ---- Control Plane work queue (lane B1, LOKI_QUEUE=control): driver tests/min/fixtures/control-queue.ts, in-process, stub runner ----
echo "TEST: control plane work queue (store, routes, loki queue with a Control Plane)"
mkdir -p "$T/queue"
res="$(bun "$ROOT/tests/min/fixtures/control-queue.ts" "$ROOT" "$T/queue" --parallel 2>&1)"; qrc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "queue: ${l#PASS }" ;; FAIL\ *) bad "queue: ${l#FAIL }" ;; COST\ *|TIME\ *) echo "  $l" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "queue driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
fails="$(grep -c '^FAIL ' <<< "$res")"
{ [ "$fails" = 0 ] && [ "$qrc" = 0 ]; } || { [ "$fails" != 0 ] && [ "$qrc" != 0 ]; } && ok "queue driver exit code agrees with its legs (rc $qrc, $fails failed)" || bad "queue driver exited $qrc with $fails failed legs"
# A worker asked to leave finishes its item: driver tests/min/fixtures/worker-leaving.ts, in-process, stub runner.
mkdir -p "$T/leaving"
lres="$(bun "$ROOT/tests/min/fixtures/worker-leaving.ts" "$ROOT" "$T/leaving" 2>&1)"; lrc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "queue leaving: ${l#PASS }" ;; FAIL\ *) bad "queue leaving: ${l#FAIL }" ;; esac
done <<< "$lres"
[ "$lrc" = 0 ] && grep -q '^PASS ' <<< "$lres" || bad "queue leaving driver exited $lrc: $(tail -3 <<< "$lres" | tr '\n' ' ')"
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    goal_queue_fails="$fails"
    goal_restart=false
    goal_settled=false
    paired_worker=false
    paired_owner=false
    paired_closure=false
    paired_observation=false
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ]; then
        [ "$(grep -Fxc 'PASS Local read-only receiver preview retains a signed miss, owner repair and fresh recovery without another dispatch' <<< "$res" || true)" = 1 ] && paired_observation=true
        [ "$(grep -Fxc 'PASS Local read-only receiver worker reopens the committed output after a lost finish reply' <<< "$res" || true)" = 1 ] && paired_worker=true
        [ "$(grep -Fxc 'PASS Local read-only receiver owner settles the original held output once after a lost reply' <<< "$res" || true)" = 1 ] && paired_owner=true
        [ "$(grep -Fxc 'PASS Local read-only receiver releases expired planning only with untouched original checkouts' <<< "$res" || true)" = 1 ] && paired_closure=true
    fi
    if [ "$paired_observation" = true ] &&
        [ "$(grep -Ec '^PAIRED_REHEARSAL \{' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -c '^PAIRED_REHEARSAL ' <<< "$res" || true)" = 1 ]; then
        sed -n 's/^PAIRED_REHEARSAL {/ENTERPRISE_PAIRED_REHEARSAL {"rc":0,"fail_count":0,"interrupted":false,/p' <<< "$res"
    else
        bad "expected one retained primary and read-only receiver observation receipt"
    fi
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ] &&
        [ "$(grep -Fxc 'PASS Local single writer requires an independent signed dependency report through rehearsal and recovery' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -Ec '^DEPENDENCY_REHEARSAL \{' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -c '^DEPENDENCY_REHEARSAL ' <<< "$res" || true)" = 1 ]; then
        sed -n 's/^DEPENDENCY_REHEARSAL {/ENTERPRISE_DEPENDENCY_REHEARSAL {"rc":0,"fail_count":0,"interrupted":false,/p' <<< "$res"
    else
        bad "expected one retained single-writer and independent dependency receipt"
    fi
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ] &&
        [ "$(grep -Fxc 'PASS Terminal scoped writer output binds a local two-service preview and staging rehearsal' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -c '^WRITER_REHEARSAL ' <<< "$res" || true)" = 1 ]; then
        # Only the parent knows how the driver terminated. Bind its result
        # to the same marker as the evidence, as with the other controls.
        sed -n "s/^WRITER_REHEARSAL {/ENTERPRISE_WRITER_REHEARSAL {\"rc\":$qrc,\"fail_count\":$goal_queue_fails,\"interrupted\":false,/p" <<< "$res"
    else
        bad "expected one complete delegated two-writer rehearsal receipt"
    fi
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ] &&
        [ "$(grep -Fxc 'PASS Local goal CLI reopens a committed result after a lost finish reply and Hub restart' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -Ec '^SINGLE_REHEARSAL \{' <<< "$res" || true)" = 1 ] &&
        [ "$(grep -c '^SINGLE_REHEARSAL ' <<< "$res" || true)" = 1 ]; then
        sed 's/^SINGLE_REHEARSAL {/ENTERPRISE_SINGLE_REHEARSAL {"rc":0,"fail_count":0,"interrupted":false,/' <<< "$res" |
            grep '^ENTERPRISE_SINGLE_REHEARSAL ' || bad "could not retain the single-repository rehearsal receipt"
    else
        bad "expected one complete single-repository rehearsal receipt"
    fi
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ] &&
        [ "$(grep -Fxc 'PASS Local goal CLI reopens a committed result after a lost finish reply and Hub restart' <<< "$res" || true)" = 1 ]; then
        goal_restart=true
    fi
    if [ "$qrc" = 0 ] && [ "$goal_queue_fails" = 0 ] &&
        [ "$(grep -Fxc 'PASS Local goal owner settles held output once after cancellation and reopens the lost reply' <<< "$res" || true)" = 1 ]; then
        goal_settled=true
    fi
fi

# Two real servers on one SQLite file and six real worker processes (`loki queue work` with a stub runner), two per repository, one per server.
# No item may be held twice and the caps (3 at once, 2 per repository) may never be passed, read back from the store's own actions rows in order.
echo "TEST: work queue across processes (two servers, six workers, one store)"
QD="$T/queue2"; mkdir -p "$QD"
# Every Hub asks for its token now, on this machine too: the servers, the workers, curl and the proxy below all use this one (a 401 anywhere turns the proofs red).
QTOK="queue-suite-$$-$RANDOM$RANDOM"
qpids=(); hpids=()
trap 'for p in "${qpids[@]:0:2}"; do _min_signal_job "$p"; done; _min_cleanup' EXIT
qserve() { (cd "$QD" && exec env LOKI_CONTROL_TOKEN="$QTOK" LOKI_QUEUE=control LOKI_CONTROL_DB="$QD/control.db" PORT=0 LOKI_QUEUE_MAX_ACTIVE=3 LOKI_QUEUE_MAX_ACTIVE_PER_REPO=2 \
    bun "$CP/src/server/serve.ts" >"$QD/$1.log" 2>&1) & qpids+=("$!"); }
qurl() { local i=0; while [ $i -lt 100 ] && ! grep -q 'listening on' "$QD/$1.log" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
    sed -n 's/^loki-control listening on \(http:[^ ]*\)/\1/p' "$QD/$1.log" | head -1 | sed 's:/*$::'; }
qserve srvA; QA="$(qurl srvA)"; qserve srvB; QB="$(qurl srvB)"
if [ -z "$QA" ] || [ -z "$QB" ]; then
    bad "two servers did not start: $(head -c 300 "$QD/srvA.log" "$QD/srvB.log" 2>/dev/null | tr '\n' ' ')"
else
    for r in r1 r2 r3; do
        for srv in A B; do
            url="$QA"; [ "$srv" = B ] && url="$QB"
            # each worker its own checkout of the repository (one queue worker runs in a checkout at a time)
            mkdir -p "$QD/$r-$srv" && git -C "$QD/$r-$srv" init -q && git -C "$QD/$r-$srv" remote add origin "https://github.com/acme/$r.git"
            LOKI_CONTROL_TOKEN="$QTOK" bun "$ROOT/tests/min/fixtures/control-queue.ts" worker "$ROOT" "$url" "$QD/$r-$srv" "$QD/ran-$r-$srv.txt" "$QD/stop" >"$QD/w-$r-$srv.log" 2>&1 & qpids+=("$!")
        done
    done
    i=0; while [ $i -lt 150 ] && [ "$(ls "$QD"/ran-*.ready 2>/dev/null | wc -l | tr -d ' ')" != 6 ]; do sleep 0.1; i=$((i + 1)); done
    for r in r1 r2 r3; do
        for i in $(seq 1 20); do curl -s -o /dev/null -X POST -H "authorization: Bearer $QTOK" -H 'content-type: application/json' --data "{\"kind\":\"start\",\"ref\":\"acme/$r#$i\",\"repo\":\"acme/$r\"}" "$QA/v1/queue/items"; done
    done
    i=0; while [ $i -lt 600 ]; do
        st="$(curl -s -H "authorization: Bearer $QTOK" "$QB/v1/queue/stats")"
        case "$st" in *'"queued":0,"leased":0,"done":60'*) break ;; esac
        sleep 0.1; i=$((i + 1))
    done
    : > "$QD/stop"
    for p in "${qpids[@]:2}"; do wait "$p" 2>/dev/null; done
    verdict="$(python3 -I - "$QD/control.db" "$QD" <<'PY'
import glob, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
items = dict(c.execute("select id, repo from queue_items").fetchall())
states = dict(c.execute("select state, count(*) from queue_items group by state").fetchall())
rows = c.execute("select id, kind, target, detail from actions where kind like 'queue.%' order by id").fetchall()
active, per, top, top_repo, leases, owners = set(), {}, 0, 0, {}, set()
for _, kind, target, detail in rows:
    if kind == "queue.lease":
        if target in active: print("DOUBLE item held twice: %s" % target); sys.exit()
        active.add(target); per[items[target]] = per.get(items[target], 0) + 1; leases[target] = leases.get(target, 0) + 1
        import json; owners.add(json.loads(detail).get("owner"))
    elif kind in ("queue.complete", "queue.fail", "queue.expire", "queue.cancel") and target in active:
        active.discard(target); per[items[target]] -= 1
    top = max(top, len(active)); top_repo = max([top_repo] + list(per.values()))
ran = [l for f in sorted(glob.glob(sys.argv[2] + "/ran-*.txt")) for l in open(f).read().split()]
by_server = {s: sum(len(open(f).read().split()) for f in glob.glob(sys.argv[2] + "/ran-*-%s.txt" % s)) for s in ("A", "B")}
ok = len(items) == 60 and states.get("done", 0) == 60 and sum(leases.values()) == 60 and max(leases.values() or [0]) == 1 and top <= 3 and top_repo <= 2 and len(ran) == 60 and len(set(ran)) == 60 and by_server["A"] > 0 and by_server["B"] > 0
print(("OK " if ok else "BAD ") + "items=%d done=%d leases=%d max_leases_per_item=%d max_active=%d max_per_repo=%d ran=%d distinct_ran=%d owners=%d expired=%d via_A=%d via_B=%d" % (
    len(items), states.get("done", 0), sum(leases.values()), max(leases.values() or [0]), top, top_repo, len(ran), len(set(ran)), len(owners),
    sum(1 for r in rows if r[1] == "queue.expire"), by_server["A"], by_server["B"]))
PY
)"
    echo "  $verdict"
    case "$verdict" in
        OK\ *) ok "two servers, six workers: 60 items each run once, never two holders, never more than 3 at once or 2 per repository, workers on both servers ran items" ;;
        *) bad "two-process proof: $verdict" ;;
    esac
fi
for p in "${qpids[@]:0:2}"; do _min_signal_job "$p"; _min_reap_stopped "$p" || exit 1; done # the two servers; the workers were waited for above
trap _min_cleanup EXIT

# The same rule at the store, where the race window is widest: four processes lease and finish 400 items as fast as they can on one file with a
# cap of 1 at once. Replaying the actions rows in order must never show two items leased together.
mkdir -p "$QD/h"
bun -e 'const { openDb } = await import(process.argv[1]); const { sqlite } = openDb(process.argv[2]); const q = await import(process.argv[3]);
  sqlite.transaction(() => { for (let i = 0; i < 400; i++) q.enqueue(sqlite, { kind: "start", ref: `acme/h#${i + 1}`, repo: "acme/h" }); })();' \
    "$CP/src/db/migrate.ts" "$QD/h/control.db" "$CP/src/server/routes/queue.ts" >/dev/null 2>&1
for k in 1 2 3 4; do bun "$ROOT/tests/min/fixtures/control-queue.ts" hammer "$ROOT" "$QD/h/control.db" >"$QD/h/$k.log" 2>&1 & hpids+=("$!"); done
for p in "${hpids[@]}"; do wait "$p" 2>/dev/null; done
hv="$(python3 -I - "$QD/h/control.db" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
active, top, leases = set(), 0, 0
for kind, target in c.execute("select kind, target from actions where kind like 'queue.%' order by id"):
    if kind == "queue.lease":
        leases += 1
        if target in active: print("BAD item held twice"); sys.exit()
        active.add(target)
    elif kind in ("queue.complete", "queue.fail", "queue.expire"):
        active.discard(target)
    top = max(top, len(active))
done = c.execute("select count(*) from queue_items where state = 'done'").fetchone()[0]
print(("OK " if top == 1 and leases == 400 and done == 400 else "BAD ") + "leases=%d done=%d max_active=%d (cap 1)" % (leases, done, top))
PY
)"
echo "  store race: $hv"
case "$hv" in OK\ *) ok "four processes on one store, cap 1: 400 items leased once each, never two at once" ;; *) bad "store race: $hv" ;; esac

# ---- A learned fact's owner and dates (knowledge-fact-terms.ts), on SQLite here and on Postgres below.
_fact_terms() { # label, temp dir, command prefix
    local label="$1" dir="$2" res rc l; shift 2
    mkdir -p "$dir/home"
    res="$("$@" HOME="$dir/home" LOKI_CONTROL=0 bun ${FT_PRELOAD:+--preload "$FT_PRELOAD"} "$ROOT/tests/min/fixtures/knowledge-fact-terms.ts" "$ROOT" "$dir" 2>&1)"; rc=$?
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "$label: ${l#PASS }" ;; FAIL\ *) bad "$label: ${l#FAIL }" ;; SKIP\ *) echo "  SKIP: $label: ${l#SKIP }" ;; esac
    done <<< "$res"
    { [ "$rc" = 0 ] && grep -q '^PASS ' <<< "$res"; } || bad "$label: incomplete driver (exit $rc): $(head -3 <<< "$res" | tr '\n' ' ')"
}
_fact_terms "fact terms" "$T/fact-terms" env -u LOKI_TEST_PG

# ---- The store on Postgres (#1000): control-store.ts, then the drivers above again with every store a Postgres database (fixtures/on-postgres.ts). A server
# of this suite's own under $T on a free port, stopped by its PID. Skipped by name when this machine has no initdb.
echo "TEST: the Hub's store on Postgres (two servers on one database, and the route drivers again)"
move_store() { # $1 temp dir, $2 Postgres server or ""
    local res rc l
    res="$(env -u LOKI_TEST_PG bun "$ROOT/tests/min/fixtures/hub-move-store.ts" "$ROOT" "$1" "$2" 2>&1)"; rc=$?
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "hub move: ${l#PASS }" ;; FAIL\ *) bad "hub move: ${l#FAIL }" ;; esac
    done <<< "$res"
    { [ "$rc" = 0 ] && grep -q '^PASS ' <<< "$res"; } || bad "hub move: incomplete driver (exit $rc): $(head -3 <<< "$res" | tr '\n' ' ')"
}
PGBIN="$(_min_postgres_bin)" || PGBIN=""
if [ -z "$PGBIN" ]; then
    echo "  SKIP: postgres (no pg_ctl and initdb on this machine)"
    move_store "$T/file-move" ""
    # the store driver's legs that need no server still run
    res="$(env -u LOKI_TEST_PG bun "$ROOT/tests/min/fixtures/control-store.ts" "$ROOT" "$T/file-store" "" 2>&1)"; file_rc=$?
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "store file: ${l#PASS }" ;; FAIL\ *) bad "store file: ${l#FAIL }" ;; esac
    done <<< "$res"
    { [ "$file_rc" = 0 ] && grep -q '^PASS ' <<< "$res"; } || bad "store file: incomplete driver (exit $file_rc): $(head -3 <<< "$res" | tr '\n' ' ')"
else
    PGPORT_="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
    if [ -z "$PGPORT_" ] ||
        ! "$PGBIN/initdb" -D "$T/pgdata" -A trust -U loki --locale=C -E UTF8 >"$T/pg-init.log" 2>&1 ||
        ! "$PGBIN/pg_ctl" -D "$T/pgdata" -l "$T/pg.log" -o "-p $PGPORT_ -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off -c max_connections=200" -w start >/dev/null 2>&1 </dev/null; then
        bad "postgres: could not start the suite-owned database"
        exit 1
    fi
    trap '"$PGBIN/pg_ctl" -D "$T/pgdata" -m immediate stop >/dev/null 2>&1; _min_cleanup' EXIT
    PGU="postgres://loki@127.0.0.1:$PGPORT_"; mkdir -p "$T/pg"
    move_store "$T/pg/move" "$PGU"
    # Re-run store coverage under the same offline environment. Enterprise
    # handoff writers ran on the primary path and own exclusive destinations.
    pg_fixture_env=(env -u LOKI_ENTERPRISE_PORTFOLIO_DIR -u LOKI_ENTERPRISE_WRITER_EVIDENCE -u LOKI_ENTERPRISE_PAIRED_EVIDENCE -u LOKI_ENTERPRISE_DEPENDENCY_EVIDENCE
        LOKI_ENTERPRISE_SIMULATION=0 LOKI_TEST_PG="$PGU")
    "${pg_fixture_env[@]}" bun "$ROOT/tests/min/fixtures/control-store.ts" "$ROOT" "$T/pg/store" "$PGU" >"$T/pg/store.log" 2>&1 & pgpids=("$!")
    for fx in tenancy people audit decisions runners queue; do
        mkdir -p "$T/pg/$fx/home"
        pg_extra=()
        if [ "$fx" = queue ]; then pg_extra=(--parallel); fi
        "${pg_fixture_env[@]}" HOME="$T/pg/$fx/home" LOKI_CONTROL=0 bun --preload "$ROOT/tests/min/fixtures/on-postgres.ts" "$ROOT/tests/min/fixtures/control-$fx.ts" "$ROOT" "$T/pg/$fx" ${pg_extra[@]+"${pg_extra[@]}"} >"$T/pg/$fx.log" 2>&1 & pgpids+=("$!")
    done
    pg_rc=()
    for p in "${pgpids[@]}"; do
        if wait "$p"; then pg_rc+=(0); else pg_rc+=("$?"); fi
    done
    mkdir -p "$T/pg/results-screens/home"
    res="$("${pg_fixture_env[@]}" HOME="$T/pg/results-screens/home" bun --preload "$ROOT/tests/min/fixtures/on-postgres.ts" "$ROOT/tests/min/fixtures/hub-results-screens.ts" "$ROOT" "$T/pg/results-screens" 2>&1)" || bad "postgres, results screens: driver exited $?"
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "postgres, results screens: ${l#PASS }" ;; FAIL\ *) bad "postgres, results screens: ${l#FAIL }" ;; esac
    done <<< "$res"
    case "$res" in *PASS*) ;; *) bad "postgres, results screens driver printed no legs" ;; esac
    FT_PRELOAD="$ROOT/tests/min/fixtures/on-postgres.ts" _fact_terms "postgres, fact terms" "$T/pg/fact-terms" "${pg_fixture_env[@]}"
    pg_index=0 pg_ok=true pg_omissions=() pg_fail_count=0 pg_interrupted=false pg_children=0 pg_ingest=false pg_refusal=false pg_owner_ingest=false
    for fx in store tenancy people audit decisions runners queue; do
        while IFS= read -r l; do
            case "$l" in
                PASS\ *) ok "postgres, $fx: ${l#PASS }" ;;
                TIME\ *) echo "  postgres, $l" ;;
                FAIL\ *)
                    bad "postgres, $fx: ${l#FAIL }"
                    pg_fail_count=$((pg_fail_count + 1))
                    pg_ok=false ;;
            esac
        done < "$T/pg/$fx.log"
        got="${pg_rc[$pg_index]}"
        pg_index=$((pg_index + 1))
        if [ "$got" -ge 128 ]; then pg_interrupted=true; fi
        if [ "$fx" = tenancy ]; then
            # Pair each declared omission with a completed primary-store check.
            if [ "$(grep '^PG_SQLITE_ONLY ' "$T/pg/$fx.log")" = "$(printf 'PG_SQLITE_ONLY %s\n' "${sqlite_legs[@]}")" ]; then
                for omission in "${sqlite_legs[@]}"; do
                    pg_omissions+=("\"$omission\"")
                    printf 'NOTE  postgres, tenancy: SQLite-only assertion omitted (%s)\n' "$omission"
                done
            else
                bad "postgres, tenancy: unexpected SQLite-only coverage"
                pg_ok=false
            fi
            if [ "$(grep -Fxc "PASS $refusal_leg" "$T/pg/$fx.log")" = 1 ] && [ "$sqlite_coverage" = true ]; then
                pg_refusal=true
            else
                bad "tenancy: incomplete scoped refusal or SQLite coverage"
                pg_ok=false
            fi
            if [ "$(grep -Fxc "PASS $owner_ingest_leg" "$T/pg/$fx.log")" = 1 ] && [ "$sqlite_coverage" = true ]; then
                pg_owner_ingest=true
            else
                bad "tenancy: missing or repeated owner-only start proof"
                pg_ok=false
            fi
            if [ "$(grep -Fxc "PASS $ingest_leg" "$T/pg/$fx.log")" = 1 ] && ! grep -Fq "FAIL $ingest_leg:" "$T/pg/$fx.log"; then
                pg_ingest=true
            else
                bad "postgres, tenancy: missing, repeated or failed scoped ingest decision"
                pg_ok=false
            fi
        fi
        if [ "$(grep -Fxc 'PG_FIXTURE_COMPLETE' "$T/pg/$fx.log")" != 1 ] ||
            ! grep -q '^PASS ' "$T/pg/$fx.log" || [ "$got" != 0 ]; then
            bad "postgres, $fx: incomplete driver or unexpected exit $got"
            pg_ok=false
        else
            pg_children=$((pg_children + 1))
        fi
    done
    # The stop fixture has its own ok/bad protocol and opens two handles to the same store.
    mkdir -p "$T/pg/stop/home"
    "${pg_fixture_env[@]}" HOME="$T/pg/stop/home" LOKI_CONTROL=0 bun --preload "$ROOT/tests/min/fixtures/on-postgres.ts" "$ROOT/tests/min/fixtures/runtime-stop.ts" "$ROOT" >"$T/pg/stop.log" 2>&1
    got=$?
    if [ "$got" -ge 128 ]; then pg_interrupted=true; fi
    stop_fails="$(grep -c '^bad ' "$T/pg/stop.log")"
    pg_fail_count=$((pg_fail_count + stop_fails))
    if [ "$got" = 0 ] && [ "$stop_fails" = 0 ] &&
       grep -q '^ok a queue transfer during gate shutdown' "$T/pg/stop.log" &&
       [ "$(grep -Fxc PG_FIXTURE_COMPLETE "$T/pg/stop.log")" = 1 ]; then
        ok "postgres, runtime-stop"
        pg_children=$((pg_children + 1))
    else
        bad "postgres, runtime-stop: $(tail -5 "$T/pg/stop.log" | tr '\n' ' ')"
        pg_ok=false
    fi
    # The Needs you cards of unsure tool calls (tool-needs.ts), on the same server.
    mkdir -p "$T/pg/tool-needs/home"
    res="$("${pg_fixture_env[@]}" HOME="$T/pg/tool-needs/home" bun --preload "$ROOT/tests/min/fixtures/on-postgres.ts" "$ROOT/tests/min/fixtures/tool-needs.ts" "$ROOT" "$T/pg/tool-needs" 2>&1)"; got=$?
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "postgres, tool needs: ${l#PASS }" ;; FAIL\ *) bad "postgres, tool needs: ${l#FAIL }"; pg_fail_count=$((pg_fail_count + 1)); pg_ok=false ;; esac
    done <<< "$res"
    { [ "$got" = 0 ] && grep -q '^PASS ' <<< "$res"; } || { bad "postgres, tool-needs: incomplete driver (exit $got): $(head -3 <<< "$res" | tr '\n' ' ')"; pg_ok=false; }
    # The level of a repository, lease credentials and the start revision, on the same server.
    mkdir -p "$T/pg/repo-level/home"
    res="$("${pg_fixture_env[@]}" HOME="$T/pg/repo-level/home" LOKI_CONTROL=0 bun --preload "$ROOT/tests/min/fixtures/on-postgres.ts" "$ROOT/tests/min/fixtures/repo-level.ts" "$ROOT" "$T/pg/repo-level" 2>&1)"; got=$?
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "postgres, repo-level: ${l#PASS }" ;; FAIL\ *) bad "postgres, repo-level: ${l#FAIL }"; pg_fail_count=$((pg_fail_count + 1)); pg_ok=false ;; esac
    done <<< "$res"
    { [ "$got" = 0 ] && grep -q '^PASS ' <<< "$res"; } || { bad "postgres, repo-level: incomplete driver (exit $got): $(head -3 <<< "$res" | tr '\n' ' ')"; pg_ok=false; }
    if "$PGBIN/pg_ctl" -D "$T/pgdata" -m immediate stop >/dev/null 2>&1; then
        trap _min_cleanup EXIT
    else
        bad "postgres: could not stop the suite-owned database"
        pg_ok=false
    fi
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
        pg_status=1
        if [ "$pg_ok" = true ] && [ "$sqlite_ingest" = true ] && [ "$tenancy_rc" = 0 ]; then pg_status=0; fi
        omissions="$(IFS=,; printf '%s' "${pg_omissions[*]-}")"
        printf 'ENTERPRISE_HUB_POSTGRES {"rc":%s,"fail_count":%s,"interrupted":%s,"complete":%s,"children":%s,"scoped_ingest_sqlite":%s,"scoped_ingest_postgres":%s,"missing_tenancy_scoped_refusal":%s,"missing_tenancy_owner_start":%s,"sqlite_only_omissions":[%s]}\n' \
            "$pg_status" "$pg_fail_count" "$pg_interrupted" "$pg_ok" "$pg_children" "$sqlite_ingest" "$pg_ingest" "$pg_refusal" "$pg_owner_ingest" "$omissions"
    fi
fi

# ---- B2 campaigns across processes: one real server, the real `loki queue campaign` CLI and real worker processes (stub runner) ----
# 1. kill -9 of the client half way through a create (its batches go through a proxy that holds each items POST 0.3 s, so the kill lands after
#    two or more of 15 batches); 2. two clients then run the same create, and then the same start, at once; 3. a campaign run by three workers is
#    killed with every process (server and workers) mid-way and continues when they are started again. Read back from the store.
echo "TEST: campaigns across processes (kill the client half way, two clients at once, kill every process and restart)"
KD="$T/camp"; mkdir -p "$KD"; kpids=()
trap 'for p in "${kpids[@]}"; do _min_signal_job "$p" KILL; done; _min_cleanup' EXIT
kserve() { (cd "$KD" && exec env LOKI_CONTROL_TOKEN="$QTOK" LOKI_QUEUE=control LOKI_CONTROL_DB="$KD/control.db" PORT="${2:-0}" LOKI_QUEUE_MAX_ACTIVE=4 LOKI_QUEUE_MAX_ACTIVE_PER_REPO=2 \
    bun "$CP/src/server/serve.ts" >"$KD/$1.log" 2>&1) & kpids+=("$!"); KSRV="$!"; }
kurl() { local i=0; while [ $i -lt 100 ] && ! grep -q 'listening on' "$KD/$1.log" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done
    sed -n 's/^loki-control listening on \(http:[^ ]*\)/\1/p' "$KD/$1.log" | head -1 | sed 's:/*$::'; }
kcli() { env LOKI_CONTROL_TOKEN="$QTOK" LOKI_QUEUE=control LOKI_CONTROL_URL="$1" bun "$ROOT/loki-ts/src/cli.ts" queue campaign "${@:2}"; }
kq() { python3 -I -c 'import sqlite3, sys; print(sqlite3.connect(sys.argv[1]).execute(sys.argv[2]).fetchone()[0])' "$KD/control.db" "$1"; }
kserve s1; KU="$(kurl s1)"
if [ -z "$KU" ]; then bad "campaign server did not start: $(head -c 300 "$KD/s1.log" | tr '\n' ' ')"; else
    python3 -I - "$KU" "$KD/proxy.port" >"$KD/proxy.log" 2>&1 <<'PY' & kpids+=("$!")
import http.server, sys, time, urllib.request, urllib.error
up = sys.argv[1]
class H(http.server.BaseHTTPRequestHandler):
    def go(self):
        body = self.rfile.read(int(self.headers.get("content-length") or 0)) if self.command == "POST" else None
        if self.command == "POST" and self.path.endswith("/items"): time.sleep(0.3)
        req = urllib.request.Request(up + self.path, data=body, method=self.command, headers={**({"content-type": "application/json"} if body is not None else {}), **({"authorization": self.headers["authorization"]} if self.headers.get("authorization") else {})})
        try: r = urllib.request.urlopen(req); code, data = r.status, r.read()
        except urllib.error.HTTPError as e: code, data = e.code, e.read()
        self.send_response(code); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(data))); self.end_headers(); self.wfile.write(data)
    do_GET = do_POST = go
    def log_message(self, *a): pass
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H); open(sys.argv[2], "w").write(str(s.server_address[1])); s.serve_forever()
PY
    i=0; while [ $i -lt 50 ] && [ ! -s "$KD/proxy.port" ]; do sleep 0.1; i=$((i + 1)); done
    PX="http://127.0.0.1:$(cat "$KD/proxy.port" 2>/dev/null)"
    for r in b1 b2 b3; do for n in $(seq 1 1000); do echo "acme/$r#$n"; done; done > "$KD/big.txt"
    kcli "$PX" create big --file "$KD/big.txt" --concurrency 4 >"$KD/cut.log" 2>&1 & cutpid=$!; kpids+=("$cutpid")
    i=0; while [ $i -lt 200 ] && [ "$(kq "select count(*) from campaign_items" 2>/dev/null || echo 0)" -lt 400 ]; do sleep 0.05; i=$((i + 1)); done
    _min_signal_job "$cutpid" KILL; _min_reap_stopped "$cutpid" || exit 1; kpids=("${kpids[@]:0:2}")
    cut_items="$(kq "select count(*) from campaign_items")"; cut_sealed="$(kq "select coalesce(max(sealed), -1) from campaigns")"
    kcli "$KU" start big >"$KD/start-cut.log" 2>&1; start_cut_rc=$?
    kcli "$KU" create big --file "$KD/big.txt" --concurrency 4 >"$KD/c1.log" 2>&1 & p1=$!
    kcli "$KU" create big --file "$KD/big.txt" --concurrency 4 >"$KD/c2.log" 2>&1 & p2=$!
    wait "$p1"; r1=$?; wait "$p2"; r2=$?
    kcli "$KU" start big >"$KD/st1.log" 2>&1 & p1=$!; kcli "$KU" start big >"$KD/st2.log" 2>&1 & p2=$!
    wait "$p1"; s1=$?; wait "$p2"; s2=$?
    got="$(kq "select count(*) from campaigns")/$(kq "select count(*) from campaign_items")/$(kq "select sealed from campaigns where name = 'big'")/$(kq "select count(*) from queue_items")/$(kq "select count(*) from actions where kind = 'campaign.start'")"
    echo "  cut at $cut_items of 3000 items (sealed $cut_sealed); start of the cut campaign rc $start_cut_rc; two creates rc $r1 $r2; two starts rc $s1 $s2; campaigns/items/sealed/queue items/starts = $got"
    { [ "$cut_items" -ge 400 ] && [ "$cut_items" -lt 3000 ] && [ "$cut_sealed" = 0 ] && [ "$start_cut_rc" = 1 ]; } \
        && ok "kill -9 of the client half way ($cut_items of 3000 stored): the campaign is not sealed and does not start" || bad "cut: items $cut_items sealed $cut_sealed start rc $start_cut_rc"
    { [ "$r1$r2$s1$s2" = 0000 ] && [ "$got" = "1/3000/1/4/1" ]; } \
        && ok "two clients run the same create and the same start at once: one sealed campaign of 3000 items, started once, 4 queue items (its concurrency)" || bad "two clients: rc $r1 $r2 $s1 $s2, got $got"
    kcli "$KU" stop big >/dev/null 2>&1
    # 3. kill every process mid-run, start them again, the campaign finishes; every item done once except those held at the kill (at least once)
    for r in w1 w2 w3; do for n in $(seq 1 20); do echo "acme/$r#$n"; done; done > "$KD/run.txt"
    kcli "$KU" create run --file "$KD/run.txt" --concurrency 4 >/dev/null 2>&1 && kcli "$KU" start run >/dev/null 2>&1
    kwork() { for r in w1 w2 w3; do
        [ -d "$KD/$r" ] || { mkdir -p "$KD/$r" && git -C "$KD/$r" init -q && git -C "$KD/$r" remote add origin "https://github.com/acme/$r.git"; }
        LOKI_CONTROL_TOKEN="$QTOK" B2_WORKER_LEASE_SEC=10 bun "$ROOT/tests/min/fixtures/control-queue.ts" worker "$ROOT" "$1" "$KD/$r" "$KD/ran-$r.txt" "$KD/stop" >>"$KD/w-$r.log" 2>&1 & kpids+=("$!"); done; }
    kwork "$KU"
    i=0; while [ $i -lt 300 ] && [ "$(kq "select count(*) from campaign_items ci join campaigns c on c.id = ci.campaign_id where c.name = 'run' and ci.state = 'done'")" -lt 12 ]; do sleep 0.05; i=$((i + 1)); done
    for p in "${kpids[@]: -3}"; do _min_signal_job "$p" KILL; _min_reap_stopped "$p" || exit 1; done # the workers first, then one more takes an item and dies with the server, so something is always held at the kill
    curl -s -o /dev/null -X POST -H "authorization: Bearer $QTOK" -H 'content-type: application/json' --data '{"owner":"killed","lease_seconds":10}' "$KU/v1/queue/lease"
    kpids=("${kpids[@]:0:2}") # only the server and proxy are still active
    for p in "${kpids[@]}"; do _min_signal_job "$p" KILL; done; for p in "${kpids[@]}"; do _min_reap_stopped "$p" || exit 1; done; kpids=()
    at_kill="$(kq "select count(*) from campaign_items ci join campaigns c on c.id = ci.campaign_id where c.name = 'run' and ci.state = 'done'")"
    held="$(kq "select count(*) from queue_items where state = 'leased'")"
    kserve s2; KU2="$(kurl s2)"
    # a server that starts gives every held lease 5 more minutes, for a worker that is still alive (13.4.0); then those 5 minutes are over, and nobody came
    stood="$(python3 -I -c 'import sqlite3, sys, datetime as d
c = sqlite3.connect(sys.argv[1], timeout=10); t = lambda s: (d.datetime.now(d.timezone.utc) + d.timedelta(seconds=s)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
print(c.execute("select count(*) from queue_items where state = ? and lease_expires_at > ?", ("leased", t(240))).fetchone()[0]); c.execute("update queue_items set lease_expires_at = ? where state = ?", (t(-1), "leased")); c.commit()' "$KD/control.db")"
    { [ "$held" -ge 1 ] && [ "$stood" = "$held" ]; } && ok "a Hub that starts again gives each lease held at the kill ($held) 5 more minutes" || bad "restart: $held leases held at the kill, $stood given more time"
    kwork "$KU2"
    i=0; while [ $i -lt 600 ] && [ "$(kq "select state from campaigns where name = 'run'")" != done ]; do sleep 0.1; i=$((i + 1)); done
    : > "$KD/stop"; sleep 0.3
    rv="$(python3 -I - "$KD/control.db" "$KD" "$held" <<'PY'
import glob, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
st = c.execute("select state from campaigns where name = 'run'").fetchone()[0]
states = dict(c.execute("select ci.state, count(*) from campaign_items ci join campaigns k on k.id = ci.campaign_id where k.name = 'run' group by ci.state").fetchall())
ran = [l for f in glob.glob(sys.argv[2] + "/ran-w*.txt") for l in open(f).read().split()]
twice = sorted(set(r for r in ran if ran.count(r) > 1))
expired = c.execute("select count(*) from actions where kind = 'queue.expire'").fetchone()[0]
ok = st == "done" and states.get("done") == 60 and len(set(ran)) == 60 and len(twice) <= 4 and 1 <= expired <= int(sys.argv[3]) # a worker that comes back may go on with the lease it held; the one that never does loses it
print(("OK " if ok else "BAD ") + "state=%s items=%s distinct_ran=%d ran_twice=%d (%s) expired_leases=%d" % (st, states, len(set(ran)), len(twice), " ".join(twice), expired))
PY
)"
    echo "  killed with $at_kill of 60 done; after restart: $rv"
    case "$rv" in OK\ *) ok "kill every process mid-campaign ($at_kill of 60 done), start server and workers again: the campaign finishes, all 60 done, only items held at the kill ran twice" ;; *) bad "restart: $rv" ;; esac
fi
for p in "${kpids[@]}"; do _min_signal_job "$p" KILL; _min_reap_stopped "$p" || exit 1; done
trap _min_cleanup EXIT

# ---- Contract before spending (Hub): driver tests/min/fixtures/control-contract.ts. Route legs in-process with a stub dry run and a stub spawn;
# the bin/loki legs and one end-to-end leg run the real dry run in a temp repository (no model call, gh and curl shimmed to fail). ----
echo "TEST: contract preview from the Hub (POST /v1/contract, GET /v1/contract/:id, POST /v1/contract/:id/start)"
mkdir -p "$T/contract"
res="$(bun "$ROOT/tests/min/fixtures/control-contract.ts" "$ROOT" "$T/contract" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "contract: ${l#PASS }" ;; FAIL\ *) bad "contract: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "contract driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

echo "TEST: the agreement in the contract preview"
mkdir -p "$T/contract-agreement"
res="$(bun "$ROOT/tests/min/fixtures/contract-agreement.ts" "$ROOT" "$T/contract-agreement" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "agreement: ${l#PASS }" ;; FAIL\ *) bad "agreement: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "agreement driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- Hub steering (lane STEER, routes/steer.ts registerSteer): driver tests/min/fixtures/control-steer.ts, in-process, nothing bound ----
# The live stub-run leg (a direction reaches a real engine run and is acknowledged) is in tests/min/engine10-e2e-stub.sh, block HUB-STEER.
# Planted defects (run 2026-12-09, each applied to routes/steer.ts alone through this suite, then the file restored byte for byte; red legs):
#   P1 lateReason ignores a started implement: S5. P2 the text is not quoted line by line: S4. P3 liveCheck ignores run.completed: S1, S7.
#   P4 (the pre-check dropped) stays green because the hard link refuses an existing inbox; P4b the pre-check dropped and the link replaced by a
#   plain write: S3. P5 no length cap: S2. P6 no same-origin check: S6. P7 stop-after-step without the live check: S8. P8 the feed marks any
#   revision as this direction (source and sha not compared): S7.
echo "TEST: control plane hub steering (direct a running run, stop after step)"
mkdir -p "$T/steer"
res="$(LOKI_CONTROL=0 bun "$ROOT/tests/min/fixtures/control-steer.ts" "$ROOT" "$T/steer" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "steer: ${l#PASS }" ;; FAIL\ *) bad "steer: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "steer driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- Runner registry (lane RUNNERS, routes/runners.ts registerRunners, e10ext/runner_report.ts): driver tests/min/fixtures/control-runners.ts ----
# In-process routes plus two real loopback servers (the ship hook and `loki queue work --once`, stub runner); throwaway HOME; no model run.
# Planted defects: listed in the fixture header, each turned its leg red.
echo "TEST: control plane runner registry (runner identity, GET /v1/runners, forget)"
mkdir -p "$T/runners"
res="$(LOKI_CONTROL=0 bun "$ROOT/tests/min/fixtures/control-runners.ts" "$ROOT" "$T/runners" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "runners: ${l#PASS }" ;; FAIL\ *) bad "runners: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "runners driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# ---- The always-on runner (#955, #828, #958, #956): driver tests/min/fixtures/control-runner.ts ----
# Real processes: the Hub server, bin/loki runner start, give, listen and stop, and the engine with its worker; the model is the e2e stub, chat and the
# tracker are stubs on 127.0.0.1, and the repository is a local bare one that github.com/acme/calc resolves to in a throwaway HOME. RUNNER_LEGS="restart
# give" runs a subset. Planted defects: listed in the fixture header, each turned its leg red.
echo "TEST: the always-on runner (restart, hand-over, stop, chat and tracker)"
mkdir -p "$T/runner" "$T/home-runner"
runner_rc=0
res="$(LOKI_CONTROL=0 HOME="$T/home-runner" bun "$ROOT/tests/min/fixtures/control-runner.ts" "$ROOT" "$T/runner" 2>&1)" || runner_rc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "runner: ${l#PASS }" ;; FAIL\ *) bad "runner: ${l#FAIL }" ;; "    "*) printf '%s\n' "$l" ;; esac
done <<< "$res"
[ "$(grep -c '^PASS ' <<< "$res")" -eq "$(wc -w <<< "${RUNNER_LEGS:-trust proof seen restart survivor answered away give stop chat}" | tr -d ' ')" ] || bad "runner: not every leg passed or ran: $(grep -v '^PASS\|^    ' <<< "$res" | tail -3 | tr '\n' ' ')"
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    paired_cli=false
    paired_runner_fails="$(grep -c '^FAIL ' <<< "$res" || true)"
    if [ "$runner_rc" = 0 ] && [ "$paired_runner_fails" = 0 ] &&
        [ "$(grep -Ec '^PASS proof \([0-9]+ s\)$' <<< "$res" || true)" = 1 ]; then
        paired_cli=true
    fi
fi


# ---- What a person says from chat or the terminal (approve a deploy, stop one goal): driver tests/min/fixtures/say.ts, a stand-in Hub and chat ----
mkdir -p "$T/say" "$T/say-home"
res="$(HOME="$T/say-home" bun "$ROOT/tests/min/fixtures/say.ts" "$ROOT" "$T/say" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "say: ${l#PASS }" ;; FAIL\ *) bad "say: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "say driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac

# The first task of a person who joins a Hub that already has work (GET /v1/me `started`, and Home): driver tests/min/fixtures/hub-first-task.ts.
mkdir -p "$T/first-task" "$T/home-first-task"
first_rc=0
res="$(HOME="$T/home-first-task" bun "$ROOT/tests/min/fixtures/hub-first-task.ts" "$ROOT" "$T/first-task" 2>&1)" || first_rc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "first task: ${l#PASS }" ;; FAIL\ *) bad "first task: ${l#FAIL }" ;; esac
done <<< "$res"
[ "$first_rc" = 0 ] || bad "hub-first-task exited $first_rc: $(tail -3 <<< "$res" | tr '\n' ' ')"

# Plan review: who the change reaches, and the buttons for approaches and edge cases: driver tests/min/fixtures/hub-plan-reach.ts.
mkdir -p "$T/home-plan-reach"
reach_rc=0
res="$(HOME="$T/home-plan-reach" bun --no-env-file "$ROOT/tests/min/fixtures/hub-plan-reach.ts" "$ROOT" 2>&1)" || reach_rc=$?
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "plan reach: ${l#PASS }" ;; FAIL\ *) bad "plan reach: ${l#FAIL }" ;; esac
done <<< "$res"
[ "$reach_rc" = 0 ] || bad "hub-plan-reach exited $reach_rc: $(tail -3 <<< "$res" | tr '\n' ' ')"

# A run that is over with a stage that never ended: that step is not done and its time does not grow. A step the run went past stays done.
CUT="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const d = await import(process.env.ROOT + "/packages/control-plane/ui/src/lib/detail.ts");
const s = (stage, status, end) => ({ stage, started_at: "2026-12-10T00:00:00Z", ended_at: end, status, reason: null });
const done = (stage) => s(stage, "completed", "2026-12-10T00:00:05Z");
const say = (a) => d.foldStages(a, false, null, null, Date.parse("2026-12-13T00:00:00Z")).map((g) => g.status + ":" + g.seconds).join(",");
console.log([say([done("verify"), s("review", "started", null)]), say([done("plan"), s("wall", "started", null), done("implement")])].join("|"));
' 2>&1)"
[ "$CUT" = 'waiting:null,waiting:null,waiting:null,waiting:5,waiting:null|waiting:null,done:5,done:5,waiting:null,waiting:null' ] \
    && ok "a stage cut off in a finished run is not done and its time does not grow" \
    || bad "cut stage gave: $CUT"

# RELEASE B: the Hub shows what a run without its own acceptance list promised before the build (runs.ts promiseView, from the plan stage event, else the
# judge event of a cut plan stage: intake-promise before Release A, understand after it), apart from acceptance; and a skipped stage on the strip says why (detail.ts skippedSay, the plan's reason
# before the Wall's default one). Plants B-P1 to B-P4 are listed in the header.
PRV="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, r = await import(R + "/packages/control-plane/src/server/runs.ts"), d = await import(R + "/packages/control-plane/ui/src/lib/detail.ts"), j = JSON.stringify;
const lines = [{ line: "The settings page lists every provider", check: "test" }, { line: "y", check: "weird" }];
const st = [{ stage: "intake", started_at: "2026-12-10T00:00:00Z", ended_at: "2026-12-10T00:00:05Z", status: "completed", reason: null }, { stage: "wall", started_at: null, ended_at: null, status: "skipped", reason: "Wall session off (default; LOKI_E10_WALL=1 turns it on)" }, { stage: "plan", started_at: null, ended_at: null, status: "skipped", reason: "small task: implementer plans; 2 promised lines written before the build" }];
const strip = d.skippedSay(d.foldStages(st, false, null, null));
console.log([j(r.promiseView([{ type: "stage.skipped", stage: "plan", data: { promise: { source: "judge", lines } } }])),
  j(r.promiseView([{ type: "stage.started", stage: "plan", data: {} }, { type: "judge", stage: "plan", data: { key: "intake-promise", promise: [lines[0]] } }])),
  j(r.promiseView([{ type: "stage.skipped", stage: "plan", data: { promise_none: "LOKI_JUDGE is off, so no model wrote the list" } }])),
  j(r.promiseView([{ type: "stage.completed", stage: "plan", data: {} }])), strip,
  j(r.promiseView([{ type: "stage.started", stage: "plan", data: {} }, { type: "judge", stage: "plan", data: { key: "understand", size: "normal", promise: [{ line: "Expired sessions are deleted", check: "unclassified" }] } }])),
  j(r.promiseView([{ type: "stage.started", stage: "plan", data: {} }, { type: "judge", stage: "plan", data: { key: "understand", size: "normal" } }]))].join("|"));
' 2>&1)"
[ "$PRV" = '{"source":"judge","lines":[{"line":"The settings page lists every provider","check":"test"},{"line":"y","check":"unclassified"}]}|{"source":"judge","lines":[{"line":"The settings page lists every provider","check":"test"}]}|{"none":"LOKI_JUDGE is off, so no model wrote the list"}|null|Skipped: Plan (small task: implementer plans; 2 promised lines written before the build).|{"source":"judge","lines":[{"line":"Expired sessions are deleted","check":"unclassified"}]}|null' ] \
    && ok "Release B Hub: a run without its own list shows the promise the plan stage recorded (an unknown check reads unclassified), the judge event of a cut plan stage (intake-promise for a run recorded before Release A, understand after it; an understand event with no promise, as for an issue with its own list, is null), or why no list was written; nothing recorded is null; a skipped Plan stage shows the plan's own reason" \
    || bad "Release B Hub gave: $PRV"

# ---- Release 11.250.0 Hub fixtures (verify in the Hub): each driver prints PASS/FAIL lines; a driver that does not exist yet is skipped with a line ----
# control-scale.ts: endpoint lists, the remote knowledge service, companies, push events, company figures and two people on one run.
# Help must not require a live Hub, a database, or a token.
if signal_help="$(LOKI_CONTROL=1 bash "$ROOT/autonomy/loki" control signals --help)" && grep -q 'feedback FILE.json' <<<"$signal_help"; then
    ok "signals help describes consented feedback"
else
    bad "signals help failed"
fi
# signals-cli-steps.ts: list prints the steps of each incident; source-add replaces a source only with --yes.
res="$(bun "$ROOT/tests/min/fixtures/signals-cli-steps.ts" "$ROOT" 2>&1)"
if [ "$(grep -c '^PASS: ' <<<"$res")" = 13 ] && ! grep -q '^FAIL' <<<"$res"; then
    ok "signals list prints each incident's steps and source-add keeps a named source"
else
    bad "signals list steps: $res"
fi
if audit_help="$(LOKI_CONTROL=1 bash "$ROOT/autonomy/loki" audit export --help)" && grep -q -- '--outbound' <<<"$audit_help"; then
    ok "audit export help includes outbound reporting"
else
    bad "audit export help failed"
fi

# control-verify-routes.ts: GET /v1/verify-pr/checks and /setup (stubbed gh). control-checks.ts: the Pull request checks page. control-setup.ts: the Loki verify setup card and the network card. control-pages.ts: the pages of 13.x, from the public proof page to moves. control-montrics.ts: the Montrics numbers, their rows, the drift check and the trace.
goal_roster_rc=127
goal_roster_fails=0
goal_roster=false
paired_goals_rc=127
paired_goals_fails=0
paired_operator=false
paired_requester=false
paired_owner_ui=false
# Three parts side by side; each driver has its own HOME and folder. Results are read back in the order below.
hub_leg() { # hub_leg <fixture>
    local tag="${1#control-}" dir=""
    [ -f "$ROOT/tests/min/fixtures/$1.ts" ] || return 0
    mkdir -p "$T/home-$tag"
    case "$tag" in checks | setup | goals) ;; *) dir="$T/$tag"; mkdir -p "$dir" ;; esac
    LOKI_CONTROL=0 HOME="$T/home-$tag" bun "$ROOT/tests/min/fixtures/$1.ts" "$ROOT" ${dir:+"$dir"}
}
_min_parts hub_leg "control-verify-routes control-checks control-setup" "control-programs-routes control-goals" \
    "control-pages control-scale drift-screens"
# Measure the first 10,000-run response with the other Hub drivers finished.
_min_parts hub_leg "control-montrics"
for spec in "verify-routes:control-verify-routes:$T/verify-routes" "checks:control-checks:" "setup:control-setup:" "programs-routes:control-programs-routes:$T/programs-routes" "goals:control-goals:" "pages:control-pages:$T/pages" "scale:control-scale:$T/scale" "montrics:control-montrics:$T/montrics" "drift-screens:drift-screens:"; do
    tag="${spec%%:*}"; rest="${spec#*:}"; fx="${rest%%:*}"; dir="${rest#*:}"
    echo "TEST: Hub $tag fixture ($fx.ts)"
    if [ ! -f "$ROOT/tests/min/fixtures/$fx.ts" ]; then echo "SKIP: tests/min/fixtures/$fx.ts does not exist yet (its lane has not landed)"; continue; fi
    _min_part_out "$fx"
    res="$part_out" fixture_rc="$part_rc"
    [ "$fixture_rc" = 0 ] || bad "$tag driver exited $fixture_rc"
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "$tag: ${l#PASS }" ;; FAIL\ *) bad "$tag: ${l#FAIL }" ;; TIME\ *) echo "  $l" ;; esac
    done <<< "$res"
    case "$res" in *PASS*) ;; *) bad "$tag driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
    # montrics-row-link.ts: an opened row of the Montrics rows dialog, in a browser. Beside control-montrics.ts.
    if [ "$fx" = control-montrics ]; then
        mkdir -p "$T/home-row-link" "$T/row-link"
        row_link="$(LOKI_CONTROL=0 HOME="$T/home-row-link" bun "$ROOT/tests/min/fixtures/montrics-row-link.ts" "$ROOT" "$T/row-link" 2>&1)" || bad "montrics row link driver exited $?"
        while IFS= read -r l; do
            case "$l" in PASS\ *) ok "montrics row link: ${l#PASS }" ;; FAIL\ *) bad "montrics row link: ${l#FAIL }" ;; SKIP\ *) echo "$l" ;; esac
        done <<< "$row_link"
        case "$row_link" in *PASS*|SKIP\ *) ;; *) bad "montrics row link driver printed no legs: $(head -3 <<< "$row_link" | tr '\n' ' ')" ;; esac
    fi
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] && [ "$fx" = control-programs-routes ]; then
        goal_roster_rc="$fixture_rc"
        goal_roster_fails="$(grep -c '^FAIL ' <<< "$res" || true)"
        if [ "$goal_roster_rc" = 0 ] && [ "$goal_roster_fails" = 0 ] &&
            [ "$(grep -Fxc 'PASS P10c machine owner reviews the exact workspace commits and cannot approve an outdated roster' <<< "$res" || true)" = 1 ]; then
            goal_roster=true
        fi
    fi
    if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ] && [ "$fx" = control-goals ]; then
        paired_goals_rc="$fixture_rc"
        paired_goals_fails="$(grep -c '^FAIL ' <<< "$res" || true)"
        if [ "$paired_goals_rc" = 0 ] && [ "$paired_goals_fails" = 0 ]; then
            [ "$(grep -Fxc 'PASS G8paired-observation signed paired rehearsal evidence keeps the receiver and original receipt pinned' <<< "$res" || true)" = 1 ] &&
            [ "$(grep -Fxc 'PASS G18paired-observation direct Learning reopens only the current paired recovery' <<< "$res" || true)" = 1 ] &&
            [ "$(grep -Fxc 'PASS G8paired only the approved primary can rehearse beside the original read-only receiver' <<< "$res" || true)" = 1 ] &&
            [ "$(grep -Fxc 'PASS G18paired the owner sees a receiver hold and rejects a stale peer digest before fetching a new plan' <<< "$res" || true)" = 1 ] && paired_owner_ui=true
            [ "$(grep -Fxc 'PASS G17b3 assigned read-only peer requires explicit review and the exact current intake' <<< "$res" || true)" = 1 ] && paired_operator=true
            [ "$(grep -Fxc 'PASS G18peer requester reopens only the exact read-only receiver and clears disputed evidence' <<< "$res" || true)" = 1 ] && paired_requester=true
        fi
    fi
done
if [ "${LOKI_ENTERPRISE_SIMULATION:-0}" = 1 ]; then
    goal_rc="$qrc"
    [ "$goal_rc" != 0 ] || goal_rc="$goal_roster_rc"
    goal_fails=$((goal_queue_fails + goal_roster_fails))
    goal_interrupted=false
    [ "$qrc" -lt 128 ] && [ "$goal_roster_rc" -lt 128 ] || goal_interrupted=true
    printf 'ENTERPRISE_GOAL_PATH {"rc":%s,"fail_count":%s,"interrupted":%s,"restart_committed":%s,"roster_reviewed":%s,"held_output_reconciled":%s}\n' \
        "$goal_rc" "$goal_fails" "$goal_interrupted" "$goal_restart" "$goal_roster" "$goal_settled"
    [ "$goal_rc" = 0 ] && [ "$goal_fails" = 0 ] && [ "$goal_interrupted" = false ] &&
        [ "$goal_restart" = true ] && [ "$goal_roster" = true ] && [ "$goal_settled" = true ] ||
        bad "goal restart, settlement and workspace roster fixtures did not complete their required cases"
    paired_rc="$qrc"
    [ "$paired_rc" != 0 ] || paired_rc="$runner_rc"
    [ "$paired_rc" != 0 ] || paired_rc="$paired_goals_rc"
    paired_fails=$((goal_queue_fails + paired_runner_fails + paired_goals_fails))
    paired_interrupted=false
    [ "$qrc" -lt 128 ] && [ "$runner_rc" -lt 128 ] && [ "$paired_goals_rc" -lt 128 ] || paired_interrupted=true
    paired_complete=false
    if [ "$paired_rc" = 0 ] && [ "$paired_fails" = 0 ] && [ "$paired_interrupted" = false ] &&
        [ "$paired_worker" = true ] && [ "$paired_owner" = true ] && [ "$paired_closure" = true ] &&
        [ "$paired_observation" = true ] && [ "$paired_owner_ui" = true ] &&
        [ "$paired_cli" = true ] && [ "$paired_operator" = true ] && [ "$paired_requester" = true ]; then
        paired_complete=true
    fi
    printf 'ENTERPRISE_PAIRED_GOAL_PATH {"rc":%s,"fail_count":%s,"interrupted":%s,"complete":%s,"worker_reopened":%s,"owner_settled":%s,"planning_closed":%s,"cli_replay_guards":%s,"operator_review":%s,"requester_scope":%s,"primary_review":%s,"signed_recovery":%s}\n' \
        "$paired_rc" "$paired_fails" "$paired_interrupted" "$paired_complete" "$paired_worker" "$paired_owner" "$paired_closure" \
        "$paired_cli" "$paired_operator" "$paired_requester" "$paired_owner_ui" "$paired_observation"
    [ "$paired_complete" = true ] || bad "ordinary paired operator review, owner decisions and worker readback did not complete"
fi

# Release 13.11.0: the Connections routes (list, test, remove, put back, test notice) against a throwaway home; its page is drawn by frame leg D9b of control-ui.ts and the axe leg D8.
TEST_NAME="Hub connections routes (control-connections.ts)"; echo "TEST: $TEST_NAME"
if [ ! -f "$ROOT/tests/min/fixtures/control-connections.ts" ]; then echo "SKIP: tests/min/fixtures/control-connections.ts does not exist yet (its lane has not landed)"; else
    mkdir -p "$T/connections/home"
    res="$(env HOME="$T/connections/home" bun "$ROOT/tests/min/fixtures/control-connections.ts" "$ROOT" "$T/connections" 2>&1)"
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "connections: ${l#PASS }" ;; FAIL\ *) bad "connections: ${l#FAIL }" ;; esac
    done <<< "$res"
    case "$res" in *PASS*) ;; *) bad "connections driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
fi

# Release 13.12.0: one line per new fixture, each against a throwaway home (changes to look at and open your app, recurring jobs in the Hub, the engine under them, answer once),
# then the Hub parts for looking after an app, an update of a pull request, what a run costs and who steps in (control-after.ts), who may learn, allow, merge and put live (learning-hub.ts),
# the read-only look before a yes (control-looks.ts), what people wrote on a waiting pull request (control-needs.ts), the cases made from taken back changes (review-eval.ts), each bug fix traced to its change and checks (review-misses.ts),
# and the book of a repository: its plan, its write and its reading (control-book.ts), and how a chapter is written from excerpts (book-write.ts).
# store-results.ts: the store tables of migration 0067, compare-fixes and the decision figures.
tag_leg() { # tag_leg <tag>:<fixture>, written tag=fixture because the name is also a file name
    local tag="${1%%=*}" fx="${1#*=}"
    [ -f "$ROOT/tests/min/fixtures/$fx.ts" ] || return 0
    mkdir -p "$T/$tag/home"
    env HOME="$T/$tag/home" bun "$ROOT/tests/min/fixtures/$fx.ts" "$ROOT" "$T/$tag"
}
_min_parts tag_leg "look-and-app=look-and-app lines-hub=lines-hub lines=lines answer-once=answer-once" \
    "control-after=control-after learning-hub=learning-hub looks=control-looks" \
    "wrote=control-needs review-eval=review-eval review-misses=review-misses book=control-book book-write=book-write stop-effects=stop-effects repo-level=repo-level" \
    "results=store-results"
for spec in "look-and-app:look-and-app" "lines-hub:lines-hub" "lines:lines" "answer-once:answer-once" "control-after:control-after" "learning-hub:learning-hub" "looks:control-looks" "wrote:control-needs" "review-eval:review-eval" "review-misses:review-misses" "book:control-book" "book-write:book-write" "results:store-results" "stop-effects:stop-effects" "repo-level:repo-level"; do
    tag="${spec%%:*}"; fx="${spec#*:}"
    echo "TEST: Hub $tag fixture ($fx.ts)"
    if [ ! -f "$ROOT/tests/min/fixtures/$fx.ts" ]; then echo "SKIP: tests/min/fixtures/$fx.ts does not exist yet (its lane has not landed)"; continue; fi
    _min_part_out "$tag=$fx"
    res="$part_out" fixture_rc="$part_rc"
    [ "$fixture_rc" = 0 ] || bad "$fx exited $fixture_rc"
    if [ "$fx" = control-needs ]; then
        _min_enterprise_gate QUEUE_ADVICE "$fixture_rc" "$res" \
            "retired_revision|PASS merge queue observations route to one owner and retire replaced group revisions without an override"
    fi
    while IFS= read -r l; do
        case "$l" in PASS\ *) ok "$tag: ${l#PASS }" ;; FAIL\ *) bad "$tag: ${l#FAIL }" ;; esac
    done <<< "$res"
    case "$res" in *PASS*) ;; *) bad "$tag driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
done

echo "TEST: Hub misses fixture (hub-misses.ts)"
res="$(bun --no-env-file "$ROOT/tests/min/fixtures/hub-misses.ts" 2>&1)" || bad "hub-misses failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in ok\ *) ok "misses: ${l#ok }" ;; bad\ *) bad "misses: ${l#bad }" ;; esac; done <<< "$res"

echo "TEST: Hub receipt key fixture (hub-receipt-key.ts)"
res="$(bun --no-env-file "$ROOT/tests/min/fixtures/hub-receipt-key.ts" 2>&1)" || bad "hub-receipt-key failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in ok\ *) ok "receipt key: ${l#ok }" ;; bad\ *) bad "receipt key: ${l#bad }" ;; esac; done <<< "$res"

echo "TEST: Hub upgrade copy (hub-upgrade-copy.ts)"
mkdir -p "$T/upgrade-copy"
res="$(HOME="$T/upgrade-copy" bun --no-env-file "$ROOT/tests/min/fixtures/hub-upgrade-copy.ts" 2>&1)" || bad "hub-upgrade-copy: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in PASS\ *) ok "${l#PASS }";; FAIL\ *) bad "${l#FAIL }";; esac; done <<< "$res"

# Hub fix release, the cards of Needs you and the frame: a card draws the steps the server sent as a numbered list above its buttons, the seen action like any
# other, the app's name and folder, a second chip for an edited or unsigned record beside the unchanged label; the frame draws no Start pill when the viewer may
# not start; every act calls pulse() so the badge, the title and the list are read again at once; the phone badge sits at the icon's top right corner. Plants C1 to C6 are listed in the header.
NYC="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, ui = R + "/packages/control-plane/ui", { renderToStaticMarkup } = await import(ui + "/node_modules/react-dom/server.js"), { createElement: h } = await import(ui + "/node_modules/react/index.js");
const { NeedsView } = await import(ui + "/src/components/NeedsYou.tsx"), { Shell } = await import(ui + "/src/components/Shell.tsx");
const act = (id: string, label: string, method: string, path: string) => ({ id, label, primary: id !== "seen", method, path, body: null, ask: [], confirm: null, instead: null });
const need = (o: object) => ({ id: "w1", kind: "hold", title: "Fix login", repo: "acme/api", why: "Waiting.", at: null, link: "#work/w1", run: { source_id: "s", run_id: "r" }, question: null, items: [], pr_url: null, goal: null, steps: [], app: null, ...o });
const a = (items: object[]) => ({ items, total: items.length, next_cursor: null, can: { answer: true }, others: 0 });
(globalThis as any).location = { hash: "#needs?open=w1", hostname: "127.0.0.1", pathname: "/", search: "" }; // since 13.18.0 a need is a row, and its steps, app and buttons are in the panel the address opens
const view = (items: object[]) => { const x = renderToStaticMarkup(h(NeedsView, { a: a(items), error: null, loading: false, onRetry() {}, onDone() {} })); return x.slice(x.indexOf("class=\"lk-panel")); };
const steps = view([need({ steps: ["Open a terminal.", "Run claude auth login."], actions: [act("start_again", "Start it again", "POST", "/v1/runs/s/r/retry"), act("seen", "Mark as seen", "POST", "/v1/work/w1/ack")] })]);
const app = view([need({ app: { name: "todo-app", folder: "/apps/todo-app" }, actions: [act("open", "Open its page", "LINK", "#work/w1")] })]);
const rec = view([need({ lines: null, odd: { kind: "edited", say: "x", record: "edited" } })]);
const none = (can: boolean) => renderToStaticMarkup(h(Shell, { menu: "home", title: "Home", open: false, onStart() {}, onToggleTheme() {}, theme: null, canStart: can }, null));
const css = await Bun.file(ui + "/src/styles/parts.css").text();
const { useAct } = await import(ui + "/src/lib/data.ts"), { usePulse } = await import(ui + "/src/lib/pulse.ts");
let submit, done = 0;
function Read() { submit = useAct(() => { done += 1; }).act; return String(usePulse()); }
const read = () => Number(renderToStaticMarkup(h(Read))), start = read();
const first = submit(async () => "Done");
let repeats = 0;
const second = submit(async () => { repeats += 1; return "Repeat"; });
const changed = (await first) && !(await second) && repeats === 0 && read() === start + 1 && done === 1;
const warned = await submit(async () => ({ t: "Check the result", warn: true }));
const denied = await submit(async () => { throw new Error("Held"); });
const refreshed = changed && warned && !denied && read() === start + 2 && done === 2;
console.log([
  /<ol[^>]*>[\s\S]*Open a terminal\.[\s\S]*Run claude auth login\.[\s\S]*<\/ol>[\s\S]*Start it again[\s\S]*Mark as seen/.test(steps),
  />todo-app<[\s\S]*\/apps\/todo-app[\s\S]*Open its page/.test(app),
  /Could cause harm[\s\S]*>Edited record</.test(rec),
  /aria-label="New work"/.test(none(true)) && !/aria-label="New work"/.test(none(false)),
  refreshed,
  /\.lk-phone \.lk-i\{display:none\}/.test(css),
].join(","));
' 2>&1 | tail -1)"
[ "$NYC" = "true,true,true,true,true,true" ] \
    && ok "Hub cards: steps as a numbered list above the buttons with the seen action, the app's name and folder, the record chip beside the unchanged label, no New work button without leave to start, pulse after every act, no icon in the phone bar for a count to cover" \
    || bad "Hub cards gave: $NYC"

# Hub, the Rounds fold's story: the seal event's stored sentences are drawn as stored (the rounds line instead of the page's own count, each round on expand, the
# findings that hold the change with a link to the pull request's changed files, the asked reader's sentence, the odd input beside Spent); a seal with no story
# draws nothing new; one from an older Loki keeps the page's own sentence. Plant S1: Rounds.tsx draws no a.say (the reader sentence), the leg must fail.
RSY="$(ROOT="$ROOT" bun --no-env-file --config=/dev/null -e '
const R = process.env.ROOT, ui = R + "/packages/control-plane/ui", { renderToStaticMarkup } = await import(ui + "/node_modules/react-dom/server.js"), { createElement: h } = await import(ui + "/node_modules/react/index.js");
const { Rounds } = await import(ui + "/src/components/Rounds.tsx"), { storyOf, roundsOf } = await import(ui + "/src/lib/detail.ts");
const seal = (story: unknown) => [{ seq: 1, ts: "2026-12-22T10:00:00Z", type: "stage.completed", stage: "seal", data: story === undefined ? {} : { story } }];
const full = { rounds: { line: "After review and to close open items, work went back to the builder 2 times (1 after review, 1 to close open items): 3 findings raised, 2 closed, 1 declined.", rounds: [{ loop: "review", n: 1, raised: 2, closed: 1, declined: 1, again: ["a.ts"], size: { files: 3, added: 10, removed: 2 }, kept: true }, { loop: "closure", n: 1, raised: 1, closed: null, declined: 0, again: [], size: null, kept: false }] },
  findings: [{ n: 1, text: "The total ignores tax.", says: "src/cart.ts:12, no line quoted", path: "src/cart.ts", line: 12 }, { n: 2, text: "A case is missing.", says: "names no place", path: null, line: null }],
  asked: { read: true, say: "A reader holds 1 thing: asked average, and nothing in the change does it.", held: [{ kind: "MISSING", n: 1, asked: "average", changed: null, words: "nothing does average", why_not: null }], said: [], unsure: ["could not tell about line 2"] },
  odd_input: { text: "1 call reported 709,665 input tokens for 4,120 characters sent" } };
const run = { model: "m", adapter: null, pr_url: "https://github.com/o/r/pull/7" };
const draw = (ev: unknown[]) => renderToStaticMarkup(h(Rounds, { rounds: roundsOf([]), built: run, running: false, cut: false, story: storyOf(ev as never) }));
const fixed = roundsOf([{ seq: 1, ts: "2026-12-22T09:00:00Z", type: "stage.started", stage: "implement", data: {} }, { seq: 2, ts: "2026-12-22T09:10:00Z", type: "stage.started", stage: "fix", data: {} }] as never), both = renderToStaticMarkup(h(Rounds, { rounds: fixed, built: run, running: false, cut: false, story: storyOf(seal(full) as never) })); // the page counts repairs of a failed check, the engine its own rounds: both are said
const a = draw(seal(full)), none = draw(seal(undefined)), older = draw([]);
const nored = draw(seal({ asked: { read: false, why: "the change was read in parts", say: "x" } }));
console.log([
  storyOf(seal(undefined) as never) === null && storyOf(seal({ rounds: 5, findings: "x", asked: [] }) as never) === null,
  a.includes("work went back to the builder 2 times (1 after review") && !a.includes("It was built in one round") && !a.includes("build round was recorded") && !a.includes("The list below") && both.includes("work went back to the builder 2 times (1 after review") && both.includes("The list below shows the one time it went back to repair a failed check"),
  /Each round[\s\S]*After review[\s\S]*closed not measured[\s\S]*Undone/.test(a),
  /Findings that hold this change[\s\S]*The total ignores tax\.[\s\S]*href="https:\/\/github\.com\/o\/r\/pull\/7\/files"[\s\S]*src\/cart\.ts:12[\s\S]*names no place/.test(a),
  /Is this what was asked[\s\S]*A reader holds 1 thing/.test(a) && a.includes("could not tell about line 2"),
  /Odd input[\s\S]*709,665 input tokens/.test(a),
  /The reader did not read this change: the change was read in parts\./.test(nored),
  !/Findings that hold|Is this what was asked|Each round|Odd input/.test(none) && none === older,
].join(","));
' 2>&1 | tail -1)"
[ "$RSY" = "true,true,true,true,true,true,true,true" ] \
    && ok "Hub Rounds fold: the stored rounds line, each round on expand, findings with their place and a changed-files link, the asked reader's sentence, the odd input beside Spent; no story draws nothing new" \
    || bad "Hub Rounds story gave: $RSY"

# Hub look, lane B0 (plan 6.4 and 6.6, run on the files of the base lane; the whole-tree guard takes over when lane Z deletes old.css): no colour, font size, corner or
# shadow (an inset edge is a border, not a shadow) is written outside styles/tokens.css, the two files stay inside their ceilings, and the shared parts hold no inline style but a custom property that carries a number.
ST="$CP/ui/src/styles"; PC="$CP/ui/src/components"
if [ -f "$ST/tokens.css" ] && [ -f "$ST/parts.css" ]; then
    n="$(cat "$ST/tokens.css" "$ST/parts.css" | wc -l | tr -d ' ')"; b="$(cat "$ST/tokens.css" "$ST/parts.css" | wc -c | tr -d ' ')"
    [ "$n" -le 520 ] && [ "$b" -le 44000 ] && ok "styles: tokens.css and parts.css hold $n lines and $b bytes, inside 520 and 44000" || bad "styles: tokens.css and parts.css hold $n lines and $b bytes, over 520 or 44000"
    out="$(grep -nE '#[0-9A-Fa-f]{3,8}([^0-9A-Za-z_]|$)|font-size:[^;}]*[0-9.]+px|font:[^;}]*[0-9.]+px|border-radius:[^;}]*[0-9.]+px|box-shadow:[^;}]*[0-9.]+px|999px' "$ST/parts.css" | grep -v 'box-shadow:inset' | head -3)"
    [ -z "$out" ] && ok "styles: parts.css writes no colour, font size, corner or shadow of its own" || bad "styles: parts.css writes a value that belongs to tokens.css: $out"
    out="$(grep -nE 'style=\{\{' "$PC/Controls.tsx" "$PC/Table.tsx" "$PC/Status.tsx" "$PC/Run.tsx" "$PC/Chart.tsx" "$PC/Icon.tsx" | head -3)"
    [ -z "$out" ] && ok "styles: the shared parts hold no inline style (a custom property goes through vars)" || bad "styles: a shared part holds an inline style: $out"
else
    bad "styles: tokens.css or parts.css is missing"
fi

# Known holes page: built from the shared parts only, no style of its own, buttons from the server.
H="packages/control-plane/ui/src/components/Holes.tsx"
if [ -f "$H" ]; then
    out="$(grep -nE 'style=\{|className="(btn|card|tw|note)|<table|#[0-9a-fA-F]{3,6}\b' "$H" | head -3)"
    [ -z "$out" ] && ok "holes: Holes.tsx uses only the shared parts and writes no style" || bad "holes: Holes.tsx holds its own style or markup: $out"
    grep -q '/v1/holes/fix' "$H" && grep -q '/decide' "$H" && grep -q 'r.actions' "$H" && ok "holes: Fix and decisions go through the Hub routes, row buttons come from the server" || bad "holes: Holes.tsx misses a Hub route or the server's actions"
else
    bad "holes: components/Holes.tsx is missing"
fi

# The shipper's loop: a Hub down then up, no re-read with nothing new, and an append made after the read.
if fx="$(HOME="$T/home" LOKI_CONTROL=0 bun --no-env-file "$ROOT/tests/min/fixtures/control-ship.ts" "$T/ship" 2>&1)"; then ok "shipper: an unchanged log is not read again and no line is lost"; else bad "shipper: $fx"; fi

# Company tools in the Hub: guard cases of the browser sign-in (tool-connect.ts) and of the note written to a linked item (tool-items.ts).
echo "TEST: company tools sign-in and linked items"
mkdir -p "$T/tool-connect/home" "$T/tool-items/home"
res="$(HOME="$T/tool-connect/home" bun "$ROOT/tests/min/fixtures/tool-connect.ts" "$T/tool-connect" 2>&1)" || bad "tool-connect failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in PASS\ *) ok "tool sign-in: ${l#PASS }" ;; FAIL\ *) bad "tool sign-in: ${l#FAIL }" ;; esac; done <<< "$res"
res="$(HOME="$T/tool-items/home" bun "$ROOT/tests/min/fixtures/tool-items.ts" 2>&1)" || bad "tool-items failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in ok\ *) ok "tool items: ${l#ok }" ;; bad\ *) bad "tool items: ${l#bad }" ;; esac; done <<< "$res"
# What a run page says of an unsure tool call, and the status-tool choice (hub-tool-decide.ts).
mkdir -p "$T/tool-decide/home"
res="$(HOME="$T/tool-decide/home" bun "$ROOT/tests/min/fixtures/hub-tool-decide.ts" 2>&1)" || bad "tool-decide failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in ok\ *) ok "tool decide: ${l#ok }" ;; bad\ *) bad "tool decide: ${l#bad }" ;; esac; done <<< "$res"
# An unsure tool call in Needs you (tool-needs.ts), on the file store; the Postgres run is with the other drivers above.
mkdir -p "$T/tool-needs/home"
res="$(HOME="$T/tool-needs/home" bun "$ROOT/tests/min/fixtures/tool-needs.ts" "$ROOT" "$T/tool-needs" 2>&1)" || bad "tool-needs failed: $(tail -3 <<< "$res" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in PASS\ *) ok "tool needs: ${l#PASS }" ;; FAIL\ *) bad "tool needs: ${l#FAIL }" ;; esac; done <<< "$res"
case "$res" in *PASS*) ;; *) bad "tool-needs driver printed no legs" ;; esac

# ---- The system map screens: driver tests/min/fixtures/hub-system-map.ts, static markup and a throwaway store, nothing bound ----
echo "TEST: the system map screens"
mkdir -p "$T/system-map"
res="$(env HOME="$T/system-map" TMPDIR="$T/system-map" bun "$ROOT/tests/min/fixtures/hub-system-map.ts" "$ROOT" 2>&1)" && ok "hub: the system map screens show each status and no hidden repository" || bad "hub: system map screens: $(head -3 <<< "$res" | tr '\n' ' ')"

finish
