#!/usr/bin/env bash
# New file: no tests/min suite owns the model chooser (auto-route.sh checks only what choose_start.ts does with the Hub's answer).
# The floor: a cheaper model is picked only when its kept share is at least the usual model's in that scope (loki-ts/src/measures/choose.ts).
. "$(dirname "$0")/lib.sh"

OUT="$(cd "$ROOT/loki-ts" && bun -e '
const { chooseBuilder } = await import("./src/measures/choose.ts"), { resolveClaudeModel } = await import("./src/util/claude_model.ts");
const row = (model, kept, settled, usd) => ({ model, kind: "all changes", settled, kept, kept_text: `${kept} of ${settled} (${Math.round((kept / settled) * 100)}%)`, cost_per_kept: `$${usd}`, cost_per_kept_usd: settled >= 10 ? usd : null, enough: settled >= 10 });
const usual = "sonnet", id = resolveClaudeModel(usual), low = resolveClaudeModel("haiku");
const ask = (repoRows, orgRows = [], u = usual) => { const c = chooseBuilder({ on: true, pinned: null, usual: u, runnable: [low, id], never: [], repoRows, orgRows }); return `${c.from} ${c.chosen} ${c.model === u || c.model === id ? "usual" : c.model === low ? "cheap" : c.model} | ${c.because}`; };
const cheap = (k, n = 10) => row(low, k, n, 0.1), dear = (k, n = 10) => row(id, k, n, 1);
console.log("worse=" + ask([cheap(1), dear(9)]));
console.log("equal=" + ask([cheap(9), dear(9)]));
console.log("few=" + ask([cheap(10), dear(3, 3)]));
console.log("org=" + ask([cheap(10), dear(3, 3)], [cheap(18, 20), dear(17, 20)]));
console.log("held=" + ask([cheap(1), dear(9)], [cheap(30, 30), dear(9)]));
console.log("nocost=" + ask([cheap(10), dear(10, 12)].map((r) => (r.model === id ? { ...r, cost_per_kept_usd: null } : r))));
console.log("none=" + ask([cheap(10), dear(0, 12)].map((r) => (r.model === id ? { ...r, cost_per_kept_usd: null } : r))));
console.log("table=" + ask([cheap(1), dear(9)], [], ""));
// by kind: the cheap model kept 10 of 10 on docs and 3 of 10 on all changes; code has no row of its own
const of = (kind, r) => ({ ...r, kind }), mixed = [cheap(3), dear(9), of("docs", cheap(10)), of("docs", dear(9))];
const kinded = (kind, agreement, rows = mixed, extra = {}) => chooseBuilder({ on: true, pinned: null, usual, runnable: [low, id], never: [], repoRows: rows, orgRows: [], kind, agreement, ...extra });
const who = (c) => (c.chosen && c.model === low ? "cheap" : "usual"), good = { matched: 8, of: 10 };
const docs = kinded("docs", good);
console.log(`docs=${who(docs)} ${docs.kind} | ${docs.because}`);
console.log("code=" + who(kinded("code", good)));
console.log("unproven=" + [kinded("docs", { matched: 7, of: 10 }), kinded("docs", { matched: 9, of: 9 }), kinded("docs", undefined)].map(who).join(" "));
console.log("nokind=" + (JSON.stringify(kinded(null, good)) === JSON.stringify(chooseBuilder({ on: true, pinned: null, usual, runnable: [low, id], never: [], repoRows: [cheap(3), dear(9)], orgRows: [] }))));
console.log("off=" + JSON.stringify(kinded("docs", good, mixed, { on: false })).includes("kind"));
console.log("moved=" + kinded("docs", good, mixed.map((r) => ({ ...r, moved_up: 2 }))).because);
const { kindMatch, routingOfRun } = await import("./src/measures/compute.ts");
const run = routingOfRun([{ type: "run.started", data: { model_policy: { chosen: { kind: "docs" } } } }, { type: "route.escalated", data: { from: low } }]);
console.log(`run=${run.predicted} ${run.moved?.[0] === low} ${JSON.stringify(routingOfRun([]))}`);
console.log("match=" + JSON.stringify(kindMatch([{ predicted: "docs", kind: "docs" }, { predicted: "docs", kind: "code" }, { kind: "code" }])));
' 2>&1)"

has() { if grep -qF -- "$1" <<< "$OUT"; then ok "$2"; else bad "$2: $OUT"; fi; }
has "worse=repository true usual |" "1 of 10 cheaper does not beat 9 of 10 usual"
has "equal=repository true cheap |" "an equal share at a lower cost is picked"
has "few=usual false usual | the usual model has fewer than 10 settled changes here to compare with" "too few usual changes: stay, and say so"
has "org=organization true cheap |" "too few in the repository: the organization compares"
has "held=repository true usual |" "a comparison in the repository is not overruled by the organization"
has "nocost=usual false usual | what the usual model costs per kept change is not known" "the usual model has no known cost: stay on it, and say why"
has "none=repository true cheap |" "a usual model that kept nothing has no cost per kept change and does not hold the choice"
has "table=repository true usual |" "the level table with no usual model does not pick the low share"
has "docs=cheap docs |" "the rows of the predicted kind are read first"
has "10 of 10 (100%) held up on docs changes in this repository" "the reason names the kind and n of N"
has "code=usual" "a kind with no rows of its own is decided on all changes"
has "unproven=usual usual usual" "a prediction that matched in under 8 of 10 stored runs, or in under 10 runs, is not used"
has "nokind=true" "with no predicted kind the answer is the same byte for byte"
has "off=false" "switched off, no kind is carried"
has "(2 of its runs on docs changes moved up to a stronger model)" "a move up is counted against the model in its kind"
has "run=docs true {}" "a run's predicted kind and the model it moved up from are read from its own events"
has 'match={"matched":1,"of":2}' "only runs with both kinds are compared"
finish
