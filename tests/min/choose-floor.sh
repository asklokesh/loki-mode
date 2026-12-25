#!/usr/bin/env bash
# New file: no tests/min suite owns the model chooser (auto-route.sh checks only what choose_start.ts does with the Hub's answer).
# The floor: a cheaper model is picked only when its kept share is at least the usual model's in that scope (loki-ts/src/measures/choose.ts).
. "$(dirname "$0")/lib.sh"

OUT="$(cd "$ROOT/loki-ts" && bun -e '
const { chooseBuilder } = await import("./src/measures/choose.ts"), { resolveClaudeModel } = await import("./src/util/claude_model.ts");
const row = (model, kept, settled, usd) => ({ model, kind: "all changes", settled, kept, kept_text: `${kept} of ${settled}`, cost_per_kept: `$${usd}`, cost_per_kept_usd: settled >= 10 ? usd : null, enough: settled >= 10 });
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
' 2>&1)"

has() { if printf '%s\n' "$OUT" | grep -qF -- "$1"; then ok "$2"; else bad "$2: $OUT"; fi; }
has "worse=repository true usual |" "1 of 10 cheaper does not beat 9 of 10 usual"
has "equal=repository true cheap |" "an equal share at a lower cost is picked"
has "few=usual false usual | the usual model has fewer than 10 settled changes here to compare with" "too few usual changes: stay, and say so"
has "org=organization true cheap |" "too few in the repository: the organization compares"
has "held=repository true usual |" "a comparison in the repository is not overruled by the organization"
has "nocost=usual false usual | what the usual model costs per kept change is not known" "the usual model has no known cost: stay on it, and say why"
has "none=repository true cheap |" "a usual model that kept nothing has no cost per kept change and does not hold the choice"
has "table=repository true usual |" "the level table with no usual model does not pick the low share"
finish
