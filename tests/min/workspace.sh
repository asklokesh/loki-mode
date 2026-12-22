#!/usr/bin/env bash
# Workspaces in TypeScript (loki-ts/src/workspace): goal-driven repo selection, inferred ordering, read-only checkouts for unselected repos, the
# selection recorded in integration.json, linked PR comments and the summary line, the infer output, the loki.yaml schema key and the CLI. Offline:
# throwaway git repos (acme/api, acme/web, acme/docs, plus acme/crm in the boundary case), a stub launcher and a fake gh on PATH. The legs are in
# tests/min/fixtures/workspace.ts, which drives the workspace functions with config objects, so no YAML parser is involved.
#
# Capability list of the workspace path (from docs/WORKSPACES.md); every item has a leg here or a run, none is left to "it still works":
#   a. config: the `workspaces:` block is validated against the schema and fails closed (a misspelled key names itself)      schema legs
#   b. list, show, status, infer, affected, run: the CLI, usage and exit 2 for a missing goal or an unknown workspace        CLI legs
#   c. `after` order, parallel start up to the concurrency, dependents of a failed repo SKIPPED, continue and report         run legs 1 to 3 below
#   d. the repo that owns the issue ref gets the ref, the others a task text naming the ref and the sibling worktrees         task_for legs
#   e. integration command once after all repos, LOKI_WS_DIR_* for every repo, timeout is a failure, per_stage gates layers  integration legs
#   f. evidence in integration.json (heads, exit code, log hash, timing, selection) and a signed composite or the reason      evidence and seal legs
#   g. exit codes: 0 all ok, 3 only budget stops, 1 otherwise, 2 usage                                                      exit-code legs
#   h. `affected`: terms, word boundaries, fallback to every repo, issue owner, unscanned repos; pruning off by default       selection legs
#   i. PR comments, linked PRs section, summary line; LOKI_WORKSPACE_COMMENT=0 turns it off                                    comment legs
#   j. `plan: true` writes plan.json, an invalid plan falls back to the generic text and says why                              plan legs
#   k. `loki start --workspace NAME <brief>` is the same runner from the primary command, combinable with --deploy            ship-front legs in delivery.sh
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. select.ts variants: drop the camel variant (words[0] + caps.slice(1)): the terms, the selection and the ordering assertions fail.
#   2. select.ts termRegex: drop the trailing (?![a-z0-9]) lookahead: acme/crm is selected through customerIdentity.
#   3. select.ts selectAffected: return the empty selection instead of the fallback: the "add dark mode" assertion fails.
#   4. select.ts selectAffected: drop the issue owner inclusion: the issue-ref assertion fails.
#   5. select.ts compose: skip merging the inferred edges: web starts concurrently with api (web-early) and the order assertion fails.
#   6. run.ts runWorkspace: default `on` to true: the default-off run misses docs and gains a selection key.
#   7. run.ts runWorkspace: do not pass extraDirs: the integration command cannot see LOKI_WS_DIR_ACME_DOCS (failed).
#   8. comment.ts render: ignore links: the Linked PRs section is gone from every comment.
#   9. select.ts inferEdges: drop the manifest branch: the infer golden assertion fails.
#  10. config.ts validate: ignore additionalProperties false: the schema assertion fails.
#  11. index.ts runWorkspaceCli: the affected subcommand writes under base_dir (or exits 0 for an unknown workspace): the CLI assertion fails.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

command -v git >/dev/null 2>&1 || { echo "workspace: git missing, skipped"; exit 0; }
command -v python3 >/dev/null 2>&1 || { echo "workspace: python3 missing, skipped"; exit 0; }

export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

R="$T/repos"
mk() { # name, then "path:content" pairs
    local n="$1"; shift
    mkdir -p "$R/$n"; git -C "$R/$n" init -q -b main
    local kv
    for kv in "$@"; do
        mkdir -p "$R/$n/$(dirname "${kv%%:*}")"
        printf '%s\n' "${kv#*:}" > "$R/$n/${kv%%:*}"
    done
    git -C "$R/$n" add -A && git -C "$R/$n" commit -q -m init
}
mk api 'package.json:{"name": "@acme/api", "version": "1.0.0"}' 'src/customer.ts:export const customerId = 1' 'src/identity.ts:export const customerIdentity = 2'
mk web 'package.json:{"name": "web", "dependencies": {"@acme/api": "^1.0.0"}}' 'src/view.ts:import { x } from "@acme/api"
const a = row.customer_id'
mk docs 'README.md:Nothing relevant here.'
mk crm 'src/id.ts:export const customerIdentity = 3'

# stub launcher: records start order; api finishes slowly; web notes whether api was done when it started
cat > "$T/launcher.sh" <<LEOF
#!/usr/bin/env bash
if [ -n "\${LOKI_WORKSPACE_PLAN_OUT:-}" ]; then [ -n "\${WS_PLAN:-}" ] && printf '%s' "\$WS_PLAN" > "\$LOKI_WORKSPACE_PLAN_OUT"; exit 0; fi
n="\$(basename "\$PWD")"
echo "start \$n" >> "$T/calls"
printf '%s\n' "task \$n: \$1" >> "$T/tasks"
[ -n "\${WS_RECEIPT:-}" ] && { mkdir -p .loki/runs/r1; printf '{"run_id":"r1"}' > .loki/runs/r1/receipt.json; }
case "\$n" in
    *api) sleep "\${WS_API_SLEEP:-0.3}"; touch "$T/api.done"; [ -n "\${WS_API_RC:-}" ] && exit "\$WS_API_RC" ;;
    *web) [ -f "$T/api.done" ] || echo "web-early" >> "$T/calls" ;;
    *docs) [ -f "$T/api.done" ] && echo "docs-late" >> "$T/calls" ;;
esac
exit 0
LEOF
chmod +x "$T/launcher.sh"

# fake gh: issue view, pr list (GH_PRS=1; web is a draft), pr comment (copies the body file)
mkdir -p "$T/bin" "$T/comments"
cat > "$T/bin/gh" <<GEOF
#!/usr/bin/env bash
case "\$1 \$2" in
    "issue view")
        [ "\${GH_ISSUE_FAIL:-0}" = 1 ] && { echo "boom" >&2; exit 1; }
        echo '{"number":7,"title":"Rename customer id","body":"","labels":[]}' ;;
    "pr list")
        [ "\${GH_PRS:-0}" = 1 ] || exit 0
        repo=""; while [ \$# -gt 0 ]; do [ "\$1" = --repo ] && repo="\$2"; shift; done
        d=false; case "\$repo" in *web) d=true ;; esac
        echo "{\"number\":1,\"url\":\"https://github.com/\$repo/pull/1\",\"isDraft\":\$d}" ;;
    "pr comment")
        repo=""; f=""; while [ \$# -gt 0 ]; do [ "\$1" = --repo ] && repo="\$2"; [ "\$1" = --body-file ] && f="\$2"; shift; done
        cp "\$f" "$T/comments/\$(echo "\$repo" | tr / _).md" ;;
esac
exit 0
GEOF
chmod +x "$T/bin/gh"
export PATH="$T/bin:$PATH"

export T ROOT
cat > "$T/argslauncher.sh" <<LEOF
#!/usr/bin/env bash
printf '%s\n' "\$1" >> "$T/args"
exit 0
LEOF
chmod +x "$T/argslauncher.sh"
out="$(LOKI_WORKSPACE_VERIFY=/usr/bin/false LOKI_WORKSPACE_LAUNCHER="$T/launcher.sh" LOKI_WORKSPACE_COMMENT=1 bun "$ROOT/tests/min/fixtures/workspace.ts" 2>&1)"
while IFS= read -r l; do
    case "$l" in
        "PASS: "*) ok "${l#PASS: }" ;;
        "FAIL: "*) bad "${l#FAIL: }" ;;
        INFO:*) printf '  %s\n' "$l" ;;
        Traceback*|*Error*) bad "python: $l" ;;
    esac
done <<< "$out"
# `loki start --workspace` and `loki workspace` through the real command with a loki.yaml (the YAML parser, the schema check, the runner and the stub launcher)
PRJ="$T/proj"; mkdir -p "$PRJ"; git -C "$PRJ" init -q -b main && printf 'x\n' > "$PRJ/a" && git -C "$PRJ" add -A && git -C "$PRJ" commit -q -m init
printf 'workspaces:\n  shop:\n    repos:\n      - {repo: acme/api, path: %s}\n      - {repo: acme/web, path: %s, after: [acme/api]}\n    integration: {command: "test -d \\"$LOKI_WS_DIR_ACME_API\\"", timeout_s: 30}\n' "$R/api" "$R/web" > "$PRJ/loki.yaml"
[ -f "$ROOT/loki-ts/dist/loki.js" ] || { echo "workspace: build loki-ts/dist first (cd loki-ts && bun run build)" >&2; exit 2; }
: > "$T/calls"
e2e="$(cd "$PRJ" && LOKI_WORKSPACE_VERIFY=/usr/bin/false LOKI_WORKSPACE_LAUNCHER="$T/launcher.sh" bun "$ROOT/loki-ts/dist/loki.js" start --workspace shop "fix it now" 2>&1)"; rc=$?
ev="$(ls -d "$PRJ"/.loki/workspaces/shop/*/ | head -1)integration.json"
[ "$rc" = 0 ] && grep -q "workspace: acme/api running" <<< "$e2e" && grep -q "workspace: acme/web running" <<< "$e2e" && grep -q '"status": "passed"' "$ev" && ! grep -q web-early "$T/calls" \
    && ok "start --workspace shop \"fix it now\" runs the loki.yaml workspace in order and exits 0 (integration passed)" || bad "start --workspace e2e: rc $rc $e2e"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" workspace list 2>&1)"
[ "$e2e" = "shop: acme/api, acme/web" ] && ok "loki workspace list reads the loki.yaml" || bad "workspace list: $e2e"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" workspace status 2>&1)"
grep -q "^shop 2" <<< "$e2e" && grep -q "acme/api  *ok" <<< "$e2e" && ok "loki workspace status lists the recorded run" || bad "workspace status: $e2e"
printf 'workspaces:\n  shop:\n    repoz: []\n' > "$PRJ/loki.yaml"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" workspace list 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "workspaces.shop.repoz: unknown key" <<< "$e2e" && ok "a misspelled loki.yaml key exits 2 and names the key" || bad "workspace config error: rc $rc $e2e"
e2e="$(cd "$PRJ" && bun "$ROOT/loki-ts/dist/loki.js" start --workspace shop 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -q "needs a brief or an issue ref" <<< "$e2e" && ok "start --workspace NAME with no brief exits 2" || bad "start --workspace without brief: rc $rc $e2e"

golden="$(printf '%s\n' "$out" | sed -n '/^INFER_BEGIN$/,/^INFER_END$/p' | sed '1d;$d')"
want='workspace shop: suggested edges (print-only; copy into loki.yaml)
acme/api
  after: []
acme/web
  after: [acme/api]
    acme/api: manifest dependency
acme/docs
  after: []'
[ "$golden" = "$want" ] && ok "infer output is byte-identical to origin/main (golden)" || bad "infer golden differs: $golden"
# Known holes on the Hub (routes/holes.ts): scans, state, organisations and held repositories, decisions by a person, the rule, the report, the queue (fixtures/control-holes.ts).
mkdir -p "$T/holes"
res="$(bun "$ROOT/tests/min/fixtures/control-holes.ts" "$ROOT" "$T/holes" 2>&1)"
while IFS= read -r l; do
    case "$l" in
        "PASS "*) ok "holes: ${l#PASS }" ;;
        "FAIL "*) bad "holes: ${l#FAIL }" ;;
    esac
done <<< "$res"
grep -q '^PASS ' <<< "$res" || bad "holes: the driver printed no legs: $res"

finish
