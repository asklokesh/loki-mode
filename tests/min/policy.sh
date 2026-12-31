#!/usr/bin/env bash
# Policy engine (src/policies/engine.js, entry check.js) and the gates that ask it.
# New file: no tests/min suite owned src/policies before lane A2 (enterprise program 2026-12-08).
# Hermetic: throwaway HOME and repos, a stub gh on PATH, no model calls, no network. Asserts:
#   1. check.js legacy output (allowed, decision, reason, requiresApproval, violations) and exit code for
#      13 policy files x 6 contexts x 2 points equal the pinned table (fixtures/policy/check-golden.txt). The
#      table equals the output before lane A2 except 6 rows: {"action":"merge"} under a file that sets only an
#      autonomy level now allows (a level never decides merge) where it denied; no caller sent merge before A2.
#   2. no policy file: check.js stdout is byte-identical to before (no record key).
#   3. a loaded file adds a decision record: 64-hex id, action, rule, result, inputs, revision = sha256 of the file.
#   4. scoped rules: risk tier, repo glob from the git origin, strictest wins, a miss allows, unknown result denies,
#      an autonomy level alone leaves merge unnamed; spend thresholds; the YAML worked example parses.
#   5. approvals: recorded only for a recorded require_approval decision under the same revision; lift that
#      decision for the same subject only; never for another subject, an edited file, or a deny.
#   6. loki merge pr (autonomy/loki) with a stub gh: no file and two files that do not name merge print
#      exactly what they print at 67eaf6a71 and merge; actions.merge deny refuses with gate: policy and does
#      not merge; require_approval refuses, `loki policy approve` records, the same head then merges, a new head
#      is refused again; a broken file merges with one note.
#   7. _deploy_policy_refusal (with check.js) prints the same refusal as 67eaf6a71 for 13 file shapes, records
#      a named decision, and a matching scoped allow rule permits deploy.
#  7b. deploy targets (#915): a target with no recorded yes is refused; `loki policy approve deploy:<target>` records it once in .loki/policies.json; a file that
#      holds only that yes sets no policy and does not replace the global one; a preview of an unproven build is allowed and labelled; production is not.
#   8. the engine10 PR gate (run_outputs.ts policyGate/prGate): no file is unchanged and carries no record;
#      require_approval is a draft with a record; a recorded approval for this run id is a ready PR.
#   9. src/policies/index.js, approval.js and cost.js are gone and nothing requires them.
#  10. budgets as policy at the run start (lane B3; its planted defects P20 to P23 are listed at the leg).
# Planted defects (each reverted, each turns a leg red):
#   P1. types.js NAMED_ONLY_ACTIONS: drop 'merge' (the level decides merge again): golden rows and leg 4 fail.
#   P2. engine.js: drop the revision from the decision id AND from findApproval (each alone still binds it): the edited-file leg fails.
#   P3. engine.js approve(): drop the require_approval check (a deny could be approved): the approve-a-deny leg fails.
#   P4. autonomy/loki _merge_policy_refusal: drop the named check: the gates file (does not name merge) refuses the merge.
#   P5. check.js: always add the record key: the no-file byte-identical leg fails.
#   P6 (M3). engine.js structuralErrors: return [] at once: the json-rules-object and unknown-actions-key legs fail (flow-list and actions-flow-map are load errors since A2 item 1).
#   P7 (M6). engine.js _evaluateRules: an unresolved scope key skips the rule again: the no-git, no-origin and no-scope-block legs fail.
#   P10 (M1a). engine.js findApproval: skip the signature check: the hand-written, edited and other-key legs fail.
#   P11 (M1b). engine.js approve: drop the build-session refusal: the check.js --approve in a session leg fails.
#   P12 (S4). engine.js approve: drop the truncate after a failed event: the read-only-event-log leg fails.
#   P13 (S5). engine.js findApproval: ignore the used markers: the single-use leg fails.
#   P14 (S3). engine.js appendPolicyEvent: write without the lock: the 40-concurrent leg fails (distinct seq below 40).
#   P25 (release prep). engine.js nextPolicySeq: read the whole log again (SEQ_TAIL_BYTES = Infinity): the S3 tail leg fails (bytes read above 64 KB at 5000 lines).
#   P15 (M4). autonomy/loki _merge_policy_refusal: return 0 when the file cannot be evaluated: the broken-file and merge-run legs fail.
#   P16 (M5). autonomy/loki _merge_pr_gated: pass "." instead of the repository top: the subdirectory leg merges.
#   P17 (M6 merge). autonomy/loki _merge_policy_refusal: leave scope.repo out of the merge context: the fork-origin leg merges.
#   P18 (M1d). engine.js decide(): accept a GitHub review by the pull request's author: the self-review leg merges.
#   P19 (M1e/S2). wiki/Enterprise.md: drop the GitHub review sentence; the wiki leg fails (and the help leg when the help sentence goes).
#   P20 (nit). engine.js runChangeIdForCommit: drop the lstat skip of a symlinked run directory: the symlink leg fails.
#   P21 (guard review 4). engine.js decide(): drop approval_note: the merge and deploy note legs fail.
#   P22 (item 8). engine.js findApproval: require a matching approval.recorded event again: the signed-without-event leg fails.
#   P23 (item 7). engine.js findApproval: decide "used" from the checkout's approvals.jsonl again: the deleted-line and copied-checkout legs fail.
#   P24 (guard review 4, item 7 docs). wiki/Enterprise.md: drop the confirmed-bypass sentence: the wiki bypass leg fails.
#   P8 (M2). engine.js decide(): lift to allow on an approval without evaluating again: the approved-deploy-with-a-failing-gate leg fails.
#   P9 (S1). engine.js: judge merge against pre_deployment gates again: the gate-list-on-merge leg fails.
#   P25 (A2 item 1). engine.js _parseBlock: break on a line deeper than its block instead of refusing it (the old reader): the plain-two-line and version-block legs fail.
#   P26 (A2 item 1). engine.js _lineValue: drop the anchor (&) refusal: the anchor-map leg fails.
#   P27 (A2 item 2). engine.js structuralErrors: drop the unknown top-level key check: the four unknown-key legs fail.
#   P28 (A2 item 2). engine.js readPolicyFile: drop jsonDuplicateKey: the JSON duplicate key leg fails.
#   P32 (A2 item 4). engine.js decide(): answer every local requirement with the approval of the decision id (the old single lookup): the B and E legs allow.
#   P33 (A2 item 4). engine.js _decideAction: drop the gate from the requirements: the C leg allows on the local approval alone.
#   P34 (A2 item 4). engine.js _decideAction: match inherited rules against the project scope (pass meta.inputScope twice): the three C scope legs allow.
#   P36 (A2 item 1). engine.js readPolicyFile: drop the empty-file refusal: the empty, spaces and comments legs allow.
#   P37 (A2 item 4). engine.js structuralErrors: drop the rule name checks: the dup, global and prefix legs fail.
#   P38 (A2 item 3). engine.js _init: drop the linked-worktree own-file refusal: the worktree own-file legs allow.
#   P35 (A2 item 6). autonomy/loki _merge_policy_refusal: drop scope_unresolved from the context: the fork-origin unreadable-PR leg merges.
#   P29 (A2 item 3). autonomy/loki _policy_files_present: drop the main-checkout (_policy_root) lines: the linked worktree merge legs merge.
#   P30 (A2 item 3). engine.js constructor: _projectDir = the given dir (no policyRoot): the linked worktree deploy and pull request gate legs allow.
#   P31 (A2 item 3). autonomy/loki _policy_root: drop the --git-dir/commondir fallback: the old-git leg fails.
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need node; need git; need bun

echo "TEST: policy engine"
# approvals are signed with the receipt key; the throwaway HOME gets one where receipt_signer.ts keeps it
mkdir -p "$HOME/.loki/keys" && chmod 700 "$HOME/.loki/keys"
node -e 'const c=require("crypto");require("fs").writeFileSync(process.argv[1],c.generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600})' "$HOME/.loki/keys/receipt-ed25519.pem"
CHECK="$ROOT/src/policies/check.js"
BASE_SHA=67eaf6a71ef479e5f0de9ddf7556cf9dcd76eb5a
sha_file() { node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1"; }
field() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{let v=JSON.parse(s);for(const k of process.argv[1].split("."))v=v==null?undefined:v[k];process.stdout.write(v===undefined?"<absent>":v===null?"<null>":typeof v==="object"?JSON.stringify(v):String(v))}catch(e){process.stdout.write("<unparseable>")}})' "$2"; }
chk() { # chk <dir> <point> <ctx> [env...] -> OUT, RC
    local dir="$1" pt="$2" ctx="$3"; shift 3
    OUT="$(cd "$dir" && env "$@" LOKI_PROJECT_DIR="$dir" node "$CHECK" "$pt" "$ctx" 2>/dev/null)"; RC=$?
}
mkfx() { local d="$T/fx/$1"; mkdir -p "$d/.loki"; [ "$2" = none ] || printf '%s' "$3" > "$d/.loki/$2"; printf '%s' "$d"; }

# ---- 1. golden table ----
G="$T/golden.txt"; : > "$G"
mkfx none none '' >/dev/null
mkfx propose policies.json '{"autonomy":"propose"}' >/dev/null
mkfx execute policies.json '{"autonomy":"execute"}' >/dev/null
mkfx operate policies.json '{"autonomy":"operate"}' >/dev/null
mkfx prdeny policies.json '{"autonomy":"operate","actions":{"pr":"deny"}}' >/dev/null
mkfx prappr policies.json '{"actions":{"pr":"require_approval"}}' >/dev/null
mkfx depallow policies.json '{"actions":{"deploy":"allow"}}' >/dev/null
mkfx badval policies.json '{"actions":{"pr":"maybe"}}' >/dev/null
mkfx badlevel policies.json '{"autonomy":"yolo"}' >/dev/null
mkfx broken policies.json '{"autonomy": ' >/dev/null
mkfx yaml policies.yaml 'autonomy: execute
actions:
  deploy: require_approval
' >/dev/null
mkfx preexec policies.json '{"pre_execution":[{"name":"agents","rule":"active_agents <= 2","action":"deny"}]}' >/dev/null
mkfx mergename policies.json '{"autonomy":"execute","actions":{"merge":"deny"}}' >/dev/null
for name in none propose execute operate prdeny prappr depallow badval badlevel broken yaml preexec mergename; do
    for ctx in '{"action":"pr"}' '{"action":"deploy"}' '{"action":"push"}' '{"action":"merge"}' '{}' '{"active_agents":3}'; do
        for pt in pre_deployment pre_execution; do
            chk "$T/fx/$name" "$pt" "$ctx"
            o="$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);const k={};for(const x of ["allowed","decision","reason","requiresApproval","violations"])k[x]=j[x];process.stdout.write(JSON.stringify(k))}catch(e){process.stdout.write("UNPARSEABLE:"+s)}})')"
            printf '%s|%s|%s|%s|%s\n' "$name" "$pt" "$ctx" "$RC" "$o" >> "$G"
        done
    done
done
if diff "$ROOT/tests/min/fixtures/policy/check-golden.txt" "$G" > "$T/golden.diff"; then
    ok "check.js legacy output and exit code equal the pinned table ($(grep -c . "$G") rows)"
else
    bad "check.js output differs from the pinned table: $(head -4 "$T/golden.diff" | tr '\n' ' ')"
fi

# ---- 2. no policy file: byte-identical ----
chk "$T/fx/none" pre_deployment '{"action":"pr","subject":"r1"}'
[ "$OUT" = '{"allowed":true,"decision":"ALLOW","reason":"No policies configured","requiresApproval":false,"violations":[]}' ] && [ "$RC" = 0 ] \
    && ok "no policy file: stdout byte-identical to before, no record key, exit 0" || bad "no policy file output: rc $RC $OUT"
[ ! -e "$T/fx/none/.loki/policy" ] && ok "no policy file: nothing written under .loki/policy" || bad "no policy file: .loki/policy was created"

# ---- 3. record shape ----
chk "$T/fx/execute" pre_deployment '{"action":"pr","subject":"run-1"}'
R="$(field "$OUT" record.id)|$(field "$OUT" record.action)|$(field "$OUT" record.rule)|$(field "$OUT" record.decision)|$(field "$OUT" record.named)|$(field "$OUT" record.inputs.point)|$(field "$OUT" record.inputs.subject)"
case "$R" in [0-9a-f]*'|pr|autonomy|allow|true|pre_deployment|run-1') [ "${#R}" -gt 64 ] && ok "record: id, action pr, rule autonomy, decision allow, named, inputs ($R)" || bad "record shape: $R" ;; *) bad "record shape: $R" ;; esac
[ "$(field "$OUT" record.policy_revision)" = "$(sha_file "$T/fx/execute/.loki/policies.json")" ] && ok "record revision is the sha256 of the policy file (run.started policy_revision)" || bad "record revision $(field "$OUT" record.policy_revision)"
ID1="$(field "$OUT" record.id)"; chk "$T/fx/execute" pre_deployment '{"subject":"run-1","action":"pr"}'
[ "$(field "$OUT" record.id)" = "$ID1" ] && ok "record id is the same for the same inputs in any key order" || bad "record id changed with key order"
chk "$T/fx/execute" pre_deployment '{"action":"pr","subject":"run-2"}'
[ "$(field "$OUT" record.id)" != "$ID1" ] && ok "record id differs for another subject" || bad "record id ignores the subject"

# ---- 4. scoped rules ----
SC="$(mkfx scoped policies.yaml 'autonomy: execute
scope:
  org: acme
  team: payments
  risk_tier: high
rules:
  - name: high-risk-merge-needs-approval
    action: merge
    risk_tier: high
    result: require_approval
  - name: no-merge-into-legacy
    action: merge
    repo: acme/legacy-*
    result: deny
  - name: big-spend
    action: spend
    max_usd: 50
    result: require_approval
')"
git -C "$SC" init -q && git -C "$SC" remote add origin https://github.com/acme/pay.git
chk "$SC" pre_deployment '{"action":"merge","subject":"h1"}'
[ "$RC" = 2 ] && [ "$(field "$OUT" record.rule)" = high-risk-merge-needs-approval ] && [ "$(field "$OUT" record.scope)" = '{"risk_tier":"high"}' ] && [ "$(field "$OUT" record.inputs.scope)" = '{"org":"acme","team":"payments","risk_tier":"high","repo":"acme/pay"}' ] \
    && ok "YAML worked example: risk_tier high requires approval for merge (exit 2, scope matched, inputs carry the resolved scope and the origin repo)" || bad "scoped approval: rc $RC rule $(field "$OUT" record.rule) scope $(field "$OUT" record.scope) inputs $(field "$OUT" record.inputs.scope)"
git -C "$SC" remote set-url origin git@github.com:acme/legacy-billing.git
chk "$SC" pre_deployment '{"action":"merge","subject":"h1"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = no-merge-into-legacy ] && [ "$(field "$OUT" record.decision)" = deny ] \
    && ok "strictest wins: the repo-glob deny beats the risk-tier approval (scp-form origin)" || bad "strictest: rc $RC rule $(field "$OUT" record.rule)"
chk "$SC" pre_deployment '{"action":"merge","subject":"h1","scope":{"risk_tier":"low"}}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.inputs.scope.risk_tier)" = low ] && ok "context scope overrides the file scope (risk_tier low, still the legacy repo deny)" || bad "context scope: rc $RC $(field "$OUT" record.inputs.scope)"
git -C "$SC" remote set-url origin https://github.com/acme/pay
chk "$SC" pre_deployment '{"action":"merge","subject":"h1","scope":{"risk_tier":"low"}}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.rule)" = '<null>' ] && [ "$(field "$OUT" record.named)" = true ] \
    && ok "no rule matches: allow, rule null, still named (the policy names merge)" || bad "scope miss: rc $RC rule $(field "$OUT" record.rule) named $(field "$OUT" record.named)"
chk "$T/fx/execute" pre_deployment '{"action":"merge"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.named)" = false ] && [ "$(field "$OUT" record.rule)" = '<null>' ] \
    && ok "an autonomy level alone does not name merge (allow, named false)" || bad "level-only merge: rc $RC named $(field "$OUT" record.named)"
for a in run spend incident; do
    chk "$T/fx/propose" pre_deployment "{\"action\":\"$a\"}"
    [ "$RC" = 0 ] && [ "$(field "$OUT" record.named)" = false ] || { bad "level-only $a: rc $RC"; continue; }
    ok "an autonomy level alone does not decide $a"
done
chk "$SC" pre_deployment '{"action":"spend","usd":49}'
r1="$RC"; chk "$SC" pre_deployment '{"action":"spend","usd":51}'
[ "$r1" = 0 ] && [ "$RC" = 2 ] && ok "spend rule applies only above max_usd (49 allow, 51 approval)" || bad "spend threshold: $r1 $RC"
UK="$(mkfx unknownres policies.json '{"rules":[{"name":"typo","action":"incident","result":"alow"}]}')"
chk "$UK" pre_deployment '{"action":"incident"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.named)" = true ] && has "a rule with an unknown result makes the file invalid: every action denied, named (fail-closed)" "$OUT" "policy file is invalid (fail-closed): rules[0]: result must be one of" || bad "unknown result: rc $RC $OUT"
MA="$(mkfx mergeallow policies.json '{"actions":{"merge":"allow"},"rules":[{"name":"r","action":"merge","result":"require_approval"}]}')"
chk "$MA" pre_deployment '{"action":"merge"}'
[ "$RC" = 2 ] && ok "an actions.merge allow does not loosen a matching rule (strictest wins)" || bad "allow plus rule: rc $RC"

# ---- 4b. review M3: a deny rule the reader cannot see never turns into an allow ----
m3() { # m3 <label> <file> <content> <want-rule>: merge is refused (exit 1) by <want-rule>, or with no record when the file cannot load
    local d; d="$(mkfx "m3-$1" "$2" "$3")"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    local rule; rule="$(field "$OUT" record.rule)"
    if [ "$RC" = 1 ] && { [ "$rule" = "$4" ] || { [ "$4" = load ] && [ "$rule" = '<absent>' ]; }; } && { [ "$4" = load ] || [ "$(field "$OUT" record.named)" = true ]; }; then
        ok "M3 $1: a deny-merge rule written this way still denies merge ($4)"
    else
        bad "M3 $1: rc $RC rule $rule named $(field "$OUT" record.named) $(field "$OUT" reason)"
    fi
}
m3 col0-list policies.yaml $'rules:\n- name: r\n  action: merge\n  result: deny' r
m3 flow-list policies.yaml 'rules: [{name: r, action: merge, result: deny}]' load
m3 trailing-comment policies.yaml $'rules:\n  - name: r\n    action: merge # the merge rule\n    result: deny' r
m3 capital-Merge policies.yaml $'rules:\n  - name: r\n    action: Merge\n    result: deny' r
m3 upper-MERGE policies.yaml $'rules:\n  - name: r\n    action: MERGE\n    result: deny' r
m3 lone-dash policies.yaml $'rules:\n  -\n    name: r\n    action: merge\n    result: deny' r
m3 actions-flow-map policies.yaml 'actions: {merge: deny}' load
m3 json-rules-object policies.json '{"rules":{"name":"r","action":"merge","result":"deny"}}' policy-file
m3 conflict-markers policies.yaml $'<<<<<<< HEAD\nautonomy: execute\n=======\nrules:\n  - name: r\n    action: merge\n    result: deny\n>>>>>>> theirs' load
m3 unknown-actions-key policies.json '{"actions":{"mergee":"deny"}}' policy-file
chk "$(mkfx m3-ok policies.yaml $'rules:\n- name: r\n  action: merge\n  result: deny\nautonomy: execute # level')" pre_deployment '{"action":"pr"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.rule)" = autonomy ] && ok "M3: a same-indent list and a trailing comment parse; the rest of the file still decides (pr allowed by autonomy execute)" || bad "M3 parse of the rest: rc $RC $(field "$OUT" reason)"

# ---- 4b2. review A2 items 1, 2, 12: the reader accepts exactly the subset it parses; anything else is a load error naming the line ----
y1() { # y1 <label> <content> <reason substring>: merge is refused (exit 1) with a load error that names the line and the reason
    local d; d="$(mkfx "y1-$1" policies.yaml "$2")"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    if [ "$RC" = 1 ] && [ "$(field "$OUT" record)" = '<absent>' ]; then has "item 1 $1: refused as a load error ($3)" "$OUT" "$3"; else bad "item 1 $1: rc $RC $(field "$OUT" reason | cut -c1-200)"; fi
}
TAILD=$'\nactions:\n  merge: deny'
for e in empty spaces comments; do
    case "$e" in empty) c='' ;; spaces) c=$'   \n\n' ;; comments) c=$'# torn\n' ;; esac
    d="$(mkfx "y1-$e" policies.yaml "$c")"; : > "$d/.loki/policies.yaml"; printf '%s' "$c" > "$d/.loki/policies.yaml"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    [ "$RC" = 1 ] && has "item 1: a policies.yaml that is $e is a load error (a torn write is a deny)" "$OUT" "the file holds no policy" || bad "item 1 $e yaml: rc $RC $OUT"
done
y1 plain-two-line $'description: merges are locked until the audit\n  is finished'"$TAILD" "line 2: a line indented deeper than its block"
y1 anchor-map $'defaults: &d\n  team: payments'"$TAILD" "line 1: an anchor (&)"
y1 version-block $'version: 1\n  extra: x'"$TAILD" "line 2: a line indented deeper than its block"
y1 merge-key $'base:\n  team: payments\nother:\n  <<: *d'"$TAILD" "line 4: a merge key (<<)"
y1 alias $'other: *d'"$TAILD" "line 1: an alias (*)"
y1 block-literal $'note: |\n  hold merges'"$TAILD" "line 1: a block scalar (| or >)"
y1 block-folded $'note: >\n  hold merges'"$TAILD" "line 1: a block scalar (| or >)"
y1 flow-map-in-list $'rules:\n  - {name: r, action: merge, result: deny}' "line 2: a flow map"
y1 key-no-value $'autonomy:'"$TAILD" "line 1: a key with no value"
y1 trailing-content "${TAILD#$'\n'}"$'\nthis line is not a key' "line 3: a line that is not"
y1 tab-indent $'actions:\n\tmerge: deny' "line 2: a tab in the indentation"
y1 second-document $'actions:\n  merge: allow\n---\nactions:\n  merge: deny' "line 3: a second YAML document"
y1 duplicate-top $'actions:\n  merge: deny\nactions:\n  merge: allow' "line 3: a duplicate key \\\"actions"
y1 duplicate-nested $'actions:\n  merge: deny\n  merge: allow' "line 3: a duplicate key \\\"merge"
y1 unclosed-quote $'actions:\n  merge: "deny' "line 2: an unclosed quote"
d="$(mkfx y1-json-dup policies.json '{"actions":{"merge":"deny","merge":"allow"}}')"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
[ "$RC" = 1 ] && has "item 2: a duplicate key in JSON is a load error, not a silent replace" "$OUT" 'duplicate key \"merge' || bad "item 2 json dup: rc $RC $OUT"
d="$(mkfx y2-quoted policies.yaml $'"actions":\n  "merge": "deny"')"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = actions.merge ] && ok "item 2: quoted keys are read (\"actions\": \"merge\": \"deny\" denies merge)" || bad "item 2 quoted keys: rc $RC $(field "$OUT" reason)"
d="$(mkfx y1-json-esc policies.json '{"actions":{"merge":"deny","m\u0065rge":"allow"}}')"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
[ "$RC" = 1 ] && has "item 2: an escaped spelling of a key is the same key (m\\u0065rge repeats merge)" "$OUT" 'duplicate key \"merge' || bad "item 2 json escaped dup: rc $RC $OUT"
y2() { # y2 <label> <file> <content> <unknown key>: every action is denied naming the unknown top-level key and the allowed keys
    local d; d="$(mkfx "y2-$1" "$2" "$3")"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    [ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = policy-file ] && has "item 2 $1: unknown top-level key \"$4\" denies, naming the allowed keys" "$OUT" "unknown top-level key \\\"$4\\\"" && has "item 2 $1: names the allowed keys" "$OUT" "allowed: autonomy, actions, rules" || bad "item 2 $1: rc $RC $(field "$OUT" reason | cut -c1-200)"
}
y2 capital-Actions policies.yaml $'Actions:\n  merge: deny' Actions
y2 policy-wrapper policies.yaml $'policy:\n  actions:\n    merge: deny' policy
y2 json-typo policies.json '{"action":{"merge":"deny"}}' action
y2 beside-wrapper policies.json '{"policies":{"actions":{"merge":"deny"}},"autonomy":"operate"}' autonomy
d="$(mkfx y12-level-comment policies.yaml 'autonomy: operate # full')"; chk "$d" pre_deployment '{"action":"deploy"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.rule)" = autonomy ] && ok "item 12: autonomy: operate # full reads operate (deploy allowed)" || bad "item 12 level comment: rc $RC $(field "$OUT" reason)"
d="$(mkfx y12-gates-comment policies.yaml $'pre_deployment:\n  - name: ci\n    gates: [tests] # unit only')"; chk "$d" pre_deployment '{"action":"pr"}'
[ "$RC" = 1 ] && has "item 12: gates: [tests] # unit only is the list [tests] (pr without the tests gate is denied)" "$OUT" "Required gate not passed: tests" || bad "item 12 gates comment: rc $RC $(field "$OUT" reason)"
# every policies file example in wiki/, docs/, skills/ and references/ still loads and names no unknown key
node -e '
const fs=require("fs"),path=require("path"),root=process.argv[1],out=process.argv[2];let n=0;
const walk=d=>{let r=[];try{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())r=r.concat(walk(p));else if(p.endsWith(".md"))r.push(p)}}catch(_){}return r};
for(const f of ["wiki","docs","skills","references"].flatMap(d=>walk(path.join(root,d)))){const L=fs.readFileSync(f,"utf8").split("\n");
for(let i=0;i<L.length;i++){const m=/^\s*```(yaml|yml|json)\s*$/.exec(L[i]);if(!m)continue;let j=i+1;while(j<L.length&&!/^\s*```/.test(L[j]))j++;const body=L.slice(i+1,j).join("\n");const ctx=L.slice(Math.max(0,i-4),i).join(" ")+" "+body.slice(0,200);
if(/policies\.(ya?ml|json)|policy file|\.loki\/polic/i.test(ctx)&&/^\s*(policies|autonomy|rules|actions|pre_execution|pre_deployment|scope)\s*:|"(policies|autonomy|rules|actions|pre_execution)"\s*:/m.test(body)){const d=path.join(out,"doc"+n);fs.mkdirSync(path.join(d,".loki"),{recursive:true});fs.writeFileSync(path.join(d,".loki","policies."+(m[1]==="json"?"json":"yaml")),body);fs.appendFileSync(path.join(out,"list"),d+"\t"+path.relative(root,f)+":"+(i+1)+"\n");n++}i=j}}' "$ROOT" "$T/docex"
dn=0; dbad=""
while IFS=$'\t' read -r d where; do
    dn=$((dn + 1)); chk "$d" pre_deployment '{"action":"merge"}'
    case "$OUT" in *"could not be loaded"*|*"policy file is invalid"*) dbad="$dbad $where" ;; esac
done < "$T/docex/list"
[ "$dn" -ge 1 ] && [ -z "$dbad" ] && ok "item 2: all $dn documented policies file examples still load with no unknown key" || bad "item 2 documented examples ($dn): refused:$dbad"

# ---- 4c. review M6: a scope the engine cannot resolve never opens a scoped deny ----
m6() { # m6 <label> <want rc> <policy json> [git setup words...]: decide merge in a fresh dir after the setup
    local d="$T/m6/$1" want="$2" pol="$3"; shift 3; mkdir -p "$d/.loki"; printf '%s' "$pol" > "$d/.loki/policies.json"
    [ "${1:-}" = nogit ] || git -C "$d" init -q
    case "${1:-}" in
        origin) git -C "$d" remote add origin "$2" ;;
        upstream) git -C "$d" remote add upstream "$2" ;;
        insteadof) git -C "$d" config url."https://github.com/".insteadOf "gh:"; git -C "$d" remote add origin "gh:$2" ;;
    esac
    chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    [ "$RC" = "$want" ] && ok "M6 $label: merge exit $want ($(field "$OUT" reason | cut -c1-90))" || bad "M6 $label: rc $RC want $want; $(field "$OUT" reason)"
}
DENY_APP='{"rules":[{"name":"app","action":"merge","repo":"acme/app","result":"deny"}]}'
label="no git" m6 nogit 1 "$DENY_APP" nogit
label="no origin" m6 noorigin 1 "$DENY_APP"
label="only an upstream remote" m6 upstream 1 "$DENY_APP" upstream https://github.com/acme/app.git
label="url.insteadOf origin" m6 insteadof 1 "$DENY_APP" insteadof acme/app
label="doubled slash" m6 dslash 1 "$DENY_APP" origin https://github.com//acme/app
label="/.git suffix" m6 dotgit 1 "$DENY_APP" origin https://github.com/acme/app/.git
label="unreadable origin" m6 badorigin 1 "$DENY_APP" origin /srv/git/app
label="another repo" m6 other 0 "$DENY_APP" origin https://github.com/acme/web.git
label="gitlab group path is not acme/app" m6 gitlab 0 "$DENY_APP" origin https://gitlab.com/group/acme/app.git
label="gitlab rule with host and group" m6 gitlab2 1 '{"rules":[{"name":"gl","action":"merge","repo":"gitlab.com/group/acme/app","result":"deny"}]}' origin git@gitlab.com:group/acme/app.git
label="Azure DevOps url" m6 azure 1 '{"rules":[{"name":"az","action":"merge","repo":"dev.azure.com/org/proj/*","result":"deny"}]}' origin https://dev.azure.com/org/proj/_git/app
label="org rule, no scope block" m6 noscope 1 '{"rules":[{"name":"org","action":"merge","org":"acme","result":"deny"}]}'
label="trailing space in scope.org" m6 space 1 '{"scope":{"org":"acme "},"rules":[{"name":"org","action":"merge","org":"acme","result":"deny"}]}'
label="an allow rule needs a resolved scope" m6 allowres 2 '{"actions":{"merge":"require_approval"},"rules":[{"name":"ok","action":"merge","repo":"acme/app","result":"allow"}]}'
mkdir -p "$HOME/.loki"; printf '%s' '{"scope":{"org":"acme"},"rules":[{"name":"org-deny","action":"merge","org":"acme","result":"deny"},{"name":"g-allow","action":"deploy","result":"allow"}],"actions":{"incident":"require_approval"}}' > "$HOME/.loki/policies.json"
label="global org deny survives a project {}" m6 global 1 '{}'
GP="$T/m6/global"; chk "$GP" pre_deployment '{"action":"incident"}'
[ "$RC" = 2 ] && [ "$(field "$OUT" record.rule)" = global:actions.incident ] && [ -n "$(field "$OUT" record.global_policy_revision | tr -d '<>absent')" ] && ok "M6: a global actions.incident require_approval applies under a project file; the record carries global_policy_revision" || bad "M6 global actions: rc $RC $(field "$OUT" record.rule)"
printf '%s' '{"rules":[{"name":"r","action":"deploy","result":"allow"}]}' > "$GP/.loki/policies.json"
chk "$GP" pre_deployment '{"action":"deploy"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.rule)" = r ] && ok "M6: a global allow rule is not inherited; the project's own allow decides" || bad "M6 global allow: rc $RC $(field "$OUT" record.rule)"
printf '%s' '{"rules": ' > "$HOME/.loki/policies.json"
chk "$GP" pre_deployment '{"action":"deploy"}'
[ "$RC" = 1 ] && has "M6: a broken global file under a project file fails closed" "$OUT" "global policy file" || bad "M6 broken global: rc $RC $OUT"
rm -f "$HOME/.loki/policies.json"

# ---- 5. approvals ----
AP="$(mkfx approve policies.json '{"actions":{"merge":"require_approval","pr":"deny"}}')"
chk "$AP" pre_deployment '{"action":"merge","subject":"head-a"}' LOKI_POLICY_RECORD=1
AID="$(field "$OUT" record.id)"
[ "$RC" = 2 ] && grep -q "\"type\":\"policy.decided\".*\"id\":\"$AID\"" "$AP/.loki/policy/events.jsonl" 2>/dev/null \
    && ok "LOKI_POLICY_RECORD=1: a named decision is appended to .loki/policy/events.jsonl as policy.decided" || bad "decision not recorded (rc $RC)"
node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);const e=l[l.length-1];const ok=e.v===1&&e.seq===0&&e.run==="change-policy"&&e.stage===null&&e.data.change_id==="policy:merge:head-a"&&["id","action","rule","decision","reason","inputs","policy_revision"].every(k=>k in e.data)&&!("verdict" in e.data);process.exit(ok?0:1)' "$AP/.loki/policy/events.jsonl" \
    && ok "the policy log is an A1 change stream (run change-policy, change_id policy:merge:<subject>, decision and policy_revision keys, no verdict)" || bad "policy log envelope shape: $(tail -1 "$AP/.loki/policy/events.jsonl")"
o="$(cd "$AP" && LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$(printf '%064d' 0)" --by alice 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "approve: an id with no recorded decision is refused" "$o" "no recorded policy decision has id" || bad "approve unknown id: rc $rc $o"
o="$(cd "$AP" && env -u LOKI_ACTOR LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$AID" 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "approve: who approves must be known" "$o" "who approves is unknown" || bad "approve without who: rc $rc $o"
o="$(cd "$AP" && LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$AID" --by alice --note "release window" 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(field "$o" by)" = alice ] && [ "$(field "$o" decision_id)" = "$AID" ] && [ "$(grep -c . "$AP/.loki/policy/approvals.jsonl")" = 1 ] \
    && grep -q '"type":"approval.recorded".*"decision":"approved","approver":"alice"' "$AP/.loki/policy/events.jsonl" \
    && ok "approve: recorded in approvals.jsonl and emitted as approval.recorded" || bad "approve: rc $rc $o"
o="$(cd "$AP" && LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$AID" --by bob 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(field "$o" existing)" = true ] && [ "$(field "$o" by)" = alice ] && [ "$(grep -c . "$AP/.loki/policy/approvals.jsonl")" = 1 ] \
    && ok "approve again: idempotent, the first approval stands" || bad "re-approve: rc $rc $o"
chk "$AP" pre_deployment '{"action":"merge","subject":"head-a"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.approval.by)" = alice ] && [ "$(field "$OUT" record.decision)" = allow ] && [ "$(field "$OUT" record.id)" = "$AID" ] \
    && has "the same decision is lifted by its approval (exit 0, record keeps its id)" "$OUT" "approved by alice" || bad "approval not honoured: rc $RC $OUT"
chk "$AP" pre_deployment '{"action":"merge","subject":"head-b"}'
[ "$RC" = 2 ] && ok "an approval does not cover another subject (new head)" || bad "approval leaked to another subject: rc $RC"
chk "$AP" pre_deployment '{"action":"merge"}'
[ "$RC" = 2 ] && ok "an approval is never honoured without a subject" || bad "approval honoured without subject: rc $RC"
chk "$AP" pre_deployment '{"action":"pr","subject":"r"}' LOKI_POLICY_RECORD=1
DID="$(field "$OUT" record.id)"
o="$(cd "$AP" && LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$DID" --by alice 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "approve: a deny decision cannot be approved" "$o" "only a require_approval decision can be approved" || bad "approve deny: rc $rc $o"
printf '%s' '{"actions":{"merge":"require_approval","pr":"deny"},"rules":[]}' > "$AP/.loki/policies.json"
chk "$AP" pre_deployment '{"action":"merge","subject":"head-a"}'
[ "$RC" = 2 ] && ok "an edited policy file (new revision) voids the approval" || bad "approval survived a policy edit: rc $RC"
o="$(cd "$AP" && LOKI_PROJECT_DIR="$AP" node "$CHECK" --approve "$AID" --by alice 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "approve: a decision made under an older revision is refused" "$o" "the policies file changed since decision" || bad "stale approve: rc $rc $o"

# every line the engine wrote to a change stream passes lane A1's validateEnvelope (engine10/events.ts), the reader the shipper and ingest use
cat "$AP/.loki/policy/events.jsonl" > "$T/stream.jsonl"
v="$(cd "$ROOT/loki-ts" && bun -e 'const { validateEnvelope } = await import("./src/engine10/events.ts"); const fs = await import("node:fs"); const bad = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => validateEnvelope(JSON.parse(l))).filter((r) => r !== null); console.log(bad.length ? bad.join("; ") : "ok")' "$T/stream.jsonl" 2>&1)"
[ "$v" = ok ] && ok "every policy.decided and approval.recorded line passes A1 validateEnvelope ($(grep -c . "$T/stream.jsonl") lines)" || bad "change stream lines refused by validateEnvelope: $v"

# ---- 5a. review M1 (a, b): an approval is a signed record nobody can write by hand ----
F1="$(mkfx m1 policies.json '{"actions":{"merge":"require_approval"}}')"
chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}' LOKI_POLICY_RECORD=1
FID="$(field "$OUT" record.id)"; FREV="$(field "$OUT" record.policy_revision)"
mkdir -p "$F1/.loki/policy"
printf '{"decision_id":"%s","policy_revision":"%s","by":"x","at":"y"}\n' "$FID" "$FREV" >> "$F1/.loki/policy/approvals.jsonl"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 2 ] && has "M1a: a hand-written approval line is ignored (exit 2) and reported" "$o" "approval by x ignored: it is not signed" || bad "M1a forged line: rc $RC '$o'"
[ "$(field "$OUT" record.approval_ignored)" != '<absent>' ] && ok "M1a: the decision record lists the ignored approval" || bad "M1a: record has no approval_ignored"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" --approve "$FID" --by "The CISO" 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(field "$o" signature.alg)" = EdDSA ] && [ "$(field "$o" os_user)" != '<null>' ] && [ "$(field "$o" source)" = local ] && ok "M1a/b: loki policy approve signs the approval (EdDSA, receipt key) and records the OS user beside --by" || bad "M1a sign: rc $rc $o"
chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.approval.by)" = "The CISO" ] && ok "M1a: the signed approval is honoured; the forged line beside it is still ignored" || bad "M1a signed honoured: rc $RC"
cp "$F1/.loki/policy/approvals.jsonl" "$T/m1-approvals.bak"
node -e 'const fs=require("fs"),f=process.argv[1];const l=fs.readFileSync(f,"utf8").trim().split("\n").map(JSON.parse);const a=l[l.length-1];a.by="Mallory";fs.writeFileSync(f,l.map(x=>JSON.stringify(x)).join("\n")+"\n")' "$F1/.loki/policy/approvals.jsonl"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 2 ] && has "M1a: a signed approval edited after signing is ignored" "$o" "its signature does not verify" || bad "M1a tamper: rc $RC '$o'"
cp "$T/m1-approvals.bak" "$F1/.loki/policy/approvals.jsonl"
# another key: the approval stays as signed; the machine key is swapped below
mv "$HOME/.loki/keys/receipt-ed25519.pem" "$T/key.bak"
node -e 'const c=require("crypto");require("fs").writeFileSync(process.argv[1],c.generateKeyPairSync("ed25519").privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600})' "$HOME/.loki/keys/receipt-ed25519.pem"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 2 ] && has "M1a: an approval signed by another key is ignored" "$o" "it is signed by another key" || bad "M1a other key: rc $RC '$o'"
rm -f "$HOME/.loki/keys/receipt-ed25519.pem"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 2 ] && has "M1a: with no signing key nothing can be verified, so no approval counts" "$o" "no receipt signing key on this machine" || bad "M1a no key check: rc $RC '$o'"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" --approve "$FID" --by bob 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "M1a: approve without the receipt key is refused" "$o" "no receipt signing key" || bad "M1a approve no key: rc $rc $o"
mv "$T/key.bak" "$HOME/.loki/keys/receipt-ed25519.pem"
cp "$F1/.loki/policy/events.jsonl" "$T/m1-events.bak"
grep -v '"approval.recorded"' "$T/m1-events.bak" > "$F1/.loki/policy/events.jsonl"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 0 ] && ok "item 8: the approval.recorded event is a record, not a control: a signed approval counts without it (the signature is what is trusted)" || bad "item 8 no event: rc $RC '$o'"
printf '{"v":1,"seq":99,"ts":"2026-12-09T00:00:00.000Z","run":"change-policy","type":"approval.recorded","stage":null,"data":{"action":"merge","decision":"approved","approver":"x","decision_id":"%s","at":"y","change_id":"c"}}\n' "$FID" >> "$F1/.loki/policy/events.jsonl"
chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}' # the hand-written approval line by x is still in approvals.jsonl
[ "$RC" = 0 ] && [ "$(field "$OUT" record.approval.by)" = "The CISO" ] && ok "item 8: a hand-written approval.recorded event does not make the hand-written approval by x count" || bad "item 8 forged event: rc $RC by $(field "$OUT" record.approval.by)"
grep -v '"policy.decided"' "$T/m1-events.bak" > "$F1/.loki/policy/events.jsonl"
o="$(cd "$F1" && LOKI_PROJECT_DIR="$F1" node "$CHECK" pre_deployment '{"action":"merge","subject":"head-f"}' 2>&1 >/dev/null)"; chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 2 ] && has "M1a: a signed approval for a decision never recorded is ignored" "$o" "no require_approval decision is recorded under its id" || bad "M1a no decision: rc $RC '$o'"
cp "$T/m1-events.bak" "$F1/.loki/policy/events.jsonl"
chk "$F1" pre_deployment '{"action":"merge","subject":"head-f"}'
[ "$RC" = 0 ] && ok "M1a: with the event log restored the signed approval counts again" || bad "M1a restore: rc $RC"
F2="$(mkfx m1b policies.json '{"actions":{"merge":"require_approval"}}')"
chk "$F2" pre_deployment '{"action":"merge","subject":"head-g"}' LOKI_POLICY_RECORD=1
GID="$(field "$OUT" record.id)"
o="$(cd "$F2" && LOKI_E10_STAGE=implement LOKI_PROJECT_DIR="$F2" node "$CHECK" --approve "$GID" --by agent 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "M1b: check.js --approve refuses inside a build session (LOKI_E10_STAGE)" "$o" "inside a Loki build session" || bad "M1b engine session: rc $rc $o"
o="$(cd "$F2" && LOKI_E10_STAGE=verify SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy approve "$GID" 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "M1b: loki policy approve refuses inside a build session" "$o" "LOKI_E10_STAGE is set" || bad "M1b cli session: rc $rc $o"
[ ! -s "$F2/.loki/policy/approvals.jsonl" ] && ok "M1b: nothing was written by the refused approvals" || bad "M1b: an approval was written in a session"
o="$(cd "$F2" && LOKI_PROJECT_DIR="$F2" node "$CHECK" --approve "$GID" --by alice --note "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 release window" 2>&1)"
has "nit: the note is redacted before it is stored" "$(cat "$F2/.loki/policy/approvals.jsonl")" "[REDACTED]"
case "$(cat "$F2/.loki/policy/approvals.jsonl")" in *ghp_abcdef*) bad "nit: the token reached approvals.jsonl" ;; *) ok "nit: the token never reaches approvals.jsonl" ;; esac
AU="$T/m1-author"; mkdir -p "$AU/.loki"; git -C "$AU" init -q; git -C "$AU" config user.email dev@acme.example; git -C "$AU" config user.name dev
printf 'x\n' > "$AU/f"; git -C "$AU" add f; git -C "$AU" commit -q -m c; AUSHA="$(git -C "$AU" rev-parse HEAD)"
printf '%s' '{"actions":{"deploy":"require_approval"}}' > "$AU/.loki/policies.json"
chk "$AU" pre_deployment "{\"action\":\"deploy\",\"subject\":\"$AUSHA\"}" LOKI_POLICY_RECORD=1
o="$(cd "$AU" && LOKI_PROJECT_DIR="$AU" node "$CHECK" --approve "$(field "$OUT" record.id)" --by dev 2>&1)"
[ "$(field "$o" git_email)" = dev@acme.example ] && [ "$(field "$o" approver_is_author)" = true ] && grep -q '"approver_is_author":true' "$AU/.loki/policy/events.jsonl" \
    && ok "M1b: the approval records the git email and that the approver is the author of the change (self-approval is visible)" || bad "M1b author: $o"

# ---- 5a2. review S4: an approval is written with its event or not at all ----
S4D="$(mkfx s4 policies.json '{"actions":{"merge":"require_approval"}}')"
chk "$S4D" pre_deployment '{"action":"merge","subject":"head-s4"}' LOKI_POLICY_RECORD=1
S4ID="$(field "$OUT" record.id)"; chmod 444 "$S4D/.loki/policy/events.jsonl"
o="$(cd "$S4D" && LOKI_PROJECT_DIR="$S4D" node "$CHECK" --approve "$S4ID" --by alice 2>&1)"; rc=$?
chmod 644 "$S4D/.loki/policy/events.jsonl"
[ "$rc" = 1 ] && [ ! -s "$S4D/.loki/policy/approvals.jsonl" ] && has "S4: a read-only event log: the approval is refused with a plain error and nothing is kept" "$o" "nothing was kept" || bad "S4: rc $rc approvals '$(cat "$S4D/.loki/policy/approvals.jsonl" 2>/dev/null | head -c 80)' out $o"
case "$o" in *"    at "*) bad "S4: the refusal printed a stack trace" ;; *) ok "S4: no stack trace" ;; esac

# ---- 5a3. review S5: an approval answers one decision once, and can expire; S3: no repeated seq ----
S5D="$(mkfx s5 policies.json '{"actions":{"deploy":"require_approval"}}')"
chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}' LOKI_POLICY_RECORD=1
(cd "$S5D" && LOKI_PROJECT_DIR="$S5D" node "$CHECK" --approve "$(field "$OUT" record.id)" --by alice >/dev/null 2>&1)
chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}'; r1="$RC"
chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}' LOKI_POLICY_RECORD=1; r2="$RC"
o="$(cd "$S5D" && LOKI_PROJECT_DIR="$S5D" node "$CHECK" pre_deployment '{"action":"deploy","subject":"c5"}' 2>&1 >/dev/null)"; chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}'
[ "$r1" = 0 ] && [ "$r2" = 0 ] && [ "$RC" = 2 ] && has "S5: an approval lifts the decision the gate acts on once; a probe does not use it up; the next deploy needs a new approval" "$o" "already used once" || bad "S5 single use: probe $r1 act $r2 then $RC '$o'"
# review item 7: the use mark lives outside the checkout, so neither a file edit nor a copied checkout makes the approval good again
[ -s "$HOME/.loki/policy/approvals-used.jsonl" ] && grep -q '"sig":' "$HOME/.loki/policy/approvals-used.jsonl" && ok "item 7: the use is marked in the machine's store under the data directory, keyed by the approval's signature" || bad "item 7: no use store at $HOME/.loki/policy/approvals-used.jsonl"
grep -v '"used"' "$S5D/.loki/policy/approvals.jsonl" > "$T/s5a" && cp "$T/s5a" "$S5D/.loki/policy/approvals.jsonl"
chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}'
[ "$RC" = 2 ] && ok "item 7: deleting the checkout's used line does not make the approval good again" || bad "item 7 edit: rc $RC"
S5C="$T/s5copy"; mkdir -p "$S5C" && cp -R "$S5D/.loki" "$S5C/.loki" && grep -v '"used"' "$S5D/.loki/policy/approvals.jsonl" > "$S5C/.loki/policy/approvals.jsonl"
chk "$S5C" pre_deployment '{"action":"deploy","subject":"c5"}'
[ "$RC" = 2 ] && ok "item 7: the approval copied into a second checkout is already used there too" || bad "item 7 copy: rc $RC"
S5ID="$(sed -n 's/.*"type":"policy.decided".*"id":"\([0-9a-f]\{64\}\)".*"decision":"require_approval".*/\1/p' "$S5D/.loki/policy/events.jsonl" | head -n 1)"
o="$(cd "$S5D" && LOKI_PROJECT_DIR="$S5D" node "$CHECK" --approve "$S5ID" --by bob 2>&1)"; rc=$?
chk "$S5D" pre_deployment '{"action":"deploy","subject":"c5"}' LOKI_POLICY_RECORD=1
[ "$rc" = 0 ] && [ "$RC" = 0 ] && [ "$(field "$OUT" record.approval.by)" = bob ] && ok "item 7: after one approval is used, a new approval of the same decision lifts it once more" || bad "item 7 re-approve: approve rc $rc ($o), decide rc $RC"
S7="$(mkfx s7 policies.json '{"actions":{"deploy":"require_approval"}}')"
chk "$S7" pre_deployment '{"action":"deploy","subject":"c7"}' LOKI_POLICY_RECORD=1
(cd "$S7" && LOKI_PROJECT_DIR="$S7" node "$CHECK" --approve "$(field "$OUT" record.id)" --by alice >/dev/null 2>&1)
chmod 000 "$HOME/.loki/policy/approvals-used.jsonl"
o="$(cd "$S7" && LOKI_PROJECT_DIR="$S7" node "$CHECK" pre_deployment '{"action":"deploy","subject":"c7"}' 2>&1 >/dev/null)"; chk "$S7" pre_deployment '{"action":"deploy","subject":"c7"}'
chmod 600 "$HOME/.loki/policy/approvals-used.jsonl"
[ "$RC" = 2 ] && has "item 7: an unreadable use store refuses the approval (fail closed)" "$o" "cannot be read" || bad "item 7 unreadable: rc $RC '$o'"
chmod 500 "$HOME/.loki/policy"
chk "$S7" pre_deployment '{"action":"deploy","subject":"c7"}' LOKI_POLICY_RECORD=1
chmod 700 "$HOME/.loki/policy"
[ "$RC" = 1 ] && has "item 7: a use store that cannot be written denies instead of letting the approval lift the gate" "$OUT" "could not be marked used" && grep -q '"decision":"deny","reason":"the approval for decision' "$S7/.loki/policy/events.jsonl" && ok "item 7: ... and the recorded decision says deny" || bad "item 7 unwritable: rc $RC $(field "$OUT" reason)"
DD="$T/datadir"; mkdir -p "$DD"
chk "$S7" pre_deployment '{"action":"deploy","subject":"c7"}' LOKI_POLICY_RECORD=1 LOKI_DATA_DIR="$DD"
[ "$RC" = 0 ] && [ -s "$DD/policy/approvals-used.jsonl" ] && ok "item 7: LOKI_DATA_DIR moves the use store (the approval, never used there, lifts the gate once)" || bad "item 7 data dir: rc $RC"
S5T="$(mkfx s5ttl policies.json '{"approval_ttl_hours":0.00001,"actions":{"deploy":"require_approval"}}')"
chk "$S5T" pre_deployment '{"action":"deploy","subject":"c6"}' LOKI_POLICY_RECORD=1
(cd "$S5T" && LOKI_PROJECT_DIR="$S5T" node "$CHECK" --approve "$(field "$OUT" record.id)" --by alice >/dev/null 2>&1)
node -e 'setTimeout(()=>{},120)'
o="$(cd "$S5T" && LOKI_PROJECT_DIR="$S5T" node "$CHECK" pre_deployment '{"action":"deploy","subject":"c6"}' 2>&1 >/dev/null)"; chk "$S5T" pre_deployment '{"action":"deploy","subject":"c6"}'
[ "$RC" = 2 ] && has "S5: approval_ttl_hours expires an approval" "$o" "it expired (approval_ttl_hours" || bad "S5 ttl: rc $RC '$o'"
S3D="$(mkfx s3 policies.json '{"actions":{"merge":"deny"}}')"; pids=""
for i in $(seq 1 40); do (cd "$S3D" && LOKI_PROJECT_DIR="$S3D" LOKI_POLICY_RECORD=1 node "$CHECK" pre_deployment "{\"action\":\"merge\",\"subject\":\"s$i\"}" >/dev/null 2>&1) & pids="$pids $!"; done
for p in $pids; do wait "$p"; done
n="$(grep -c . "$S3D/.loki/policy/events.jsonl")"; u="$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);console.log(new Set(l.map(e=>e.seq)).size)' "$S3D/.loki/policy/events.jsonl")"
[ "$n" = 40 ] && [ "$u" = 40 ] && [ ! -e "$S3D/.loki/policy/events.jsonl.lock" ] && ok "S3: 40 concurrent decisions write 40 lines with 40 distinct seq, and leave no lock behind" || bad "S3: $n lines, $u distinct seq"
# 5000 recorded decisions already in the log: the next append reads only the tail to find its seq (a bounded number of bytes),
# and its seq is still one above the last. A preload counts every byte this process reads from the policy log.
S3T="$(mkfx s3tail policies.json '{"actions":{"merge":"deny"}}')"; mkdir -p "$S3T/.loki/policy"
node -e 'const fs=require("fs");let o="";for(let i=0;i<5000;i++)o+=JSON.stringify({v:1,seq:i,ts:"2026-12-09T00:00:00.000Z",run:"change-policy",type:"policy.decided",stage:null,data:{id:"d"+i,action:"merge",decision:"deny",change_id:"policy:merge:s"+i}})+"\n";fs.writeFileSync(process.argv[1],o)' "$S3T/.loki/policy/events.jsonl"
cat > "$T/policy-readcount.js" <<'JS'
const fs = require('fs');
const target = process.env.RC_TARGET;
const fds = new Set();
let bytes = 0;
const open0 = fs.openSync, close0 = fs.closeSync, read0 = fs.readSync, rfs0 = fs.readFileSync;
fs.openSync = function (p) { const fd = open0.apply(fs, arguments); if (String(p) === target) fds.add(fd); return fd; };
fs.closeSync = function (fd) { fds.delete(fd); return close0.apply(fs, arguments); };
fs.readSync = function (fd) { const n = read0.apply(fs, arguments); if (fds.has(fd)) bytes += n; return n; };
fs.readFileSync = function (p) { const r = rfs0.apply(fs, arguments); if (String(p) === target) bytes += Buffer.byteLength(r); return r; };
process.on('exit', function () { fs.writeFileSync(process.env.RC_OUT, String(bytes)); });
JS
SZ="$(wc -c < "$S3T/.loki/policy/events.jsonl" | tr -d ' ')"
(cd "$S3T" && RC_TARGET="$S3T/.loki/policy/events.jsonl" RC_OUT="$T/policy-readcount.txt" LOKI_PROJECT_DIR="$S3T" LOKI_POLICY_RECORD=1 node -r "$T/policy-readcount.js" "$CHECK" pre_deployment '{"action":"merge","subject":"tail1"}' >/dev/null 2>&1)
rb="$(cat "$T/policy-readcount.txt" 2>/dev/null || echo none)"
ls5="$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);const e=l[l.length-1];console.log(l.length+" "+e.seq+" "+e.data.change_id)' "$S3T/.loki/policy/events.jsonl" 2>&1)"
case "$rb" in ''|*[!0-9]*) rbok=0 ;; *) [ "$rb" -le 65536 ] && rbok=1 || rbok=0 ;; esac
[ "$rbok" = 1 ] && [ "$ls5" = "5001 5000 policy:merge:tail1" ] && ok "S3 tail: with 5000 lines ($SZ bytes) the append reads $rb bytes of the log and records seq 5000" || bad "S3 tail: read $rb of $SZ bytes, last line '$ls5'"

# ---- 5a4. review A2 item 4: every require_approval rule and action gate is answered separately, each by its own source ----
reqid() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const q=(JSON.parse(s).record.requirements||[]).find(x=>x.rule===process.argv[1]);process.stdout.write(q?q.id:"")}catch(e){}})' "$2"; }
apv() { (cd "$1" && LOKI_PROJECT_DIR="$1" node "$CHECK" --approve "$2" --by "$3" 2>&1); }
GHX='"pr_author":"octo","github_review":{"by":"rev2","head":"hb"}' # pr_author is an input of the decision (as loki merge sends it); github_review is not
# (B) a github_review rule plus a more specific local rule: one local approval answered both
B4="$(mkfx a4b policies.json '{"rules":[{"name":"needs-gh-review","action":"merge","result":"require_approval","approval_source":"github_review"},{"name":"pay-local","action":"merge","repo":"acme/pay","result":"require_approval"}]}')"
chk "$B4" pre_deployment '{"action":"merge","subject":"hb","pr_author":"octo","scope":{"repo":"acme/pay"}}' LOKI_POLICY_RECORD=1
B4L="$(reqid "$OUT" pay-local)"; B4G="$(reqid "$OUT" needs-gh-review)"
[ "$RC" = 2 ] && [ "$(field "$OUT" record.requirements.length)" = 2 ] && [ -n "$B4L" ] && [ -n "$B4G" ] && [ "$B4L" != "$B4G" ] && ok "item 4 B: two requirements, each with its own id" || bad "item 4 B setup: rc $RC $(field "$OUT" record.requirements)"
o="$(apv "$B4" "$B4L" alice)"; chk "$B4" pre_deployment '{"action":"merge","subject":"hb","pr_author":"octo","scope":{"repo":"acme/pay"}}'
[ "$RC" = 2 ] && has "item 4 B: a local approval of the local rule does not answer the github_review rule (still refused, naming it)" "$OUT" "unanswered: needs-gh-review (an approving GitHub review" || bad "item 4 B: rc $RC $(field "$OUT" reason)"
case "$(field "$OUT" reason)" in *"unanswered: needs-gh-review"*pay-local*) bad "item 4 B: the answered local rule is still listed" ;; *) ok "item 4 B: the answered local rule is not listed" ;; esac
o="$(apv "$B4" "$B4G" alice)"; rc=$?
[ "$rc" = 1 ] && has "item 4 B: approving the github_review requirement locally is refused" "$o" "a local approval does not count" || bad "item 4 B local for gh: rc $rc $o"
chk "$B4" pre_deployment "{\"action\":\"merge\",\"subject\":\"hb\",\"scope\":{\"repo\":\"acme/pay\"},$GHX}"
[ "$RC" = 0 ] && has "item 4 B honest: the GitHub review plus the local approval allow" "$OUT" "approved: needs-gh-review by rev2; pay-local by alice" || bad "item 4 B honest: rc $RC $(field "$OUT" reason)"
# (C) a global github_review rule plus a project actions.merge require_approval: a repository cannot drop the second-person rule
mkdir -p "$HOME/.loki"; printf '%s' '{"rules":[{"name":"two-person","action":"merge","result":"require_approval","approval_source":"github_review"}]}' > "$HOME/.loki/policies.json"
C4="$(mkfx a4c policies.json '{"actions":{"merge":"require_approval"}}')"
chk "$C4" pre_deployment '{"action":"merge","subject":"hb","pr_author":"octo"}' LOKI_POLICY_RECORD=1
C4A="$(reqid "$OUT" actions.merge)"; o="$(apv "$C4" "$C4A" alice)"
chk "$C4" pre_deployment '{"action":"merge","subject":"hb","pr_author":"octo"}'
[ "$RC" = 2 ] && has "item 4 C: a local approval of the project gate does not answer the global github_review rule" "$OUT" "unanswered: global:two-person (an approving GitHub review" || bad "item 4 C: rc $RC $(field "$OUT" reason)"
chk "$C4" pre_deployment "{\"action\":\"merge\",\"subject\":\"hb\",$GHX}"
[ "$RC" = 0 ] && ok "item 4 C honest: the GitHub review plus the local approval allow" || bad "item 4 C honest: rc $RC $(field "$OUT" reason)"
printf '%s' '{"rules":[{"name":"two-person","action":"merge","result":"require_approval","approval_source":"github_review","risk_tier":"high"}],"scope":{"risk_tier":"high"}}' > "$HOME/.loki/policies.json"
C5="$(mkfx a4c-scope policies.json '{"scope":{"risk_tier":"low"},"actions":{"merge":"allow"}}')"
chk "$C5" pre_deployment '{"action":"merge","subject":"hb","pr_author":"octo"}'
[ "$RC" = 2 ] && [ "$(field "$OUT" record.rule)" = global:two-person ] && ok "item 4 C: a project scope block cannot move a global rule out of its scope (risk_tier low over the global high)" || bad "item 4 C scope: rc $RC $(field "$OUT" reason)"
printf '%s' '{"rules":[{"name":"org-review","action":"merge","org":"acme","result":"require_approval","approval_source":"github_review"},{"name":"pay-deploy","action":"deploy","repo":"acme/pay","result":"deny"}]}' > "$HOME/.loki/policies.json"
C6="$(mkfx a4c-noglobalscope policies.json '{"scope":{"org":"other","repo":"other/x"},"actions":{"merge":"allow","deploy":"allow"}}')"
chk "$C6" pre_deployment '{"action":"merge","subject":"hb"}'
[ "$RC" = 2 ] && [ "$(field "$OUT" record.rule)" = global:org-review ] && ok "item 4 C: with no global scope value, a project scope.org does not move a global org rule out of scope (unresolved, so it applies)" || bad "item 4 C org: rc $RC $(field "$OUT" reason)"
git -C "$C6" init -q && git -C "$C6" remote add origin https://github.com/acme/pay.git
chk "$C6" pre_deployment '{"action":"deploy"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = global:pay-deploy ] && ok "item 4 C: a project scope.repo does not replace the origin for a global repo rule (deploy denied)" || bad "item 4 C repo: rc $RC $(field "$OUT" reason)"
rm -f "$HOME/.loki/policies.json"
for nm in dup global prefix; do
    case "$nm" in dup) pol='{"rules":[{"name":"r","action":"merge","result":"require_approval"},{"name":"r","action":"merge","result":"require_approval","approval_source":"github_review"}]}' ; want='is used by rules[0] too' ;;
        global) pol='{"rules":[{"name":"global:two-person","action":"merge","result":"require_approval"}]}' ; want='is reserved' ;;
        prefix) pol='{"rules":[{"name":"actions.merge","action":"merge","result":"require_approval"}]}' ; want='is reserved' ;; esac
    d="$(mkfx "a4-name-$nm" policies.json "$pol")"; chk "$d" pre_deployment '{"action":"merge","subject":"h"}'
    [ "$RC" = 1 ] && has "item 4: a rule name that would share a requirement id ($nm) makes the file invalid" "$OUT" "$want" || bad "item 4 name $nm: rc $RC $(field "$OUT" reason)"
done
# (E) two local require_approval rules: one approval covered both
E4="$(mkfx a4e policies.json '{"rules":[{"name":"r1","action":"deploy","result":"require_approval"},{"name":"r2","action":"deploy","result":"require_approval"}]}')"
chk "$E4" pre_deployment '{"action":"deploy","subject":"c4"}' LOKI_POLICY_RECORD=1
E1="$(reqid "$OUT" r1)"; E2="$(reqid "$OUT" r2)"; o="$(apv "$E4" "$E1" alice)"
chk "$E4" pre_deployment '{"action":"deploy","subject":"c4"}'
[ "$RC" = 2 ] && has "item 4 E: one approval answers one rule; the other is named with its own approve command" "$OUT" "unanswered: r2 (record it with: loki policy approve $E2)" || bad "item 4 E: rc $RC $(field "$OUT" reason)"
o="$(apv "$E4" "$E2" bob)"; chk "$E4" pre_deployment '{"action":"deploy","subject":"c4"}' LOKI_POLICY_RECORD=1
[ "$RC" = 0 ] && has "item 4 E honest: each rule approved on its own allows" "$OUT" "approved: r1 by alice; r2 by bob" || bad "item 4 E honest: rc $RC $(field "$OUT" reason)"
chk "$E4" pre_deployment '{"action":"deploy","subject":"c4"}'
[ "$RC" = 2 ] && ok "item 4 E: both approvals were marked used by the gate that acted" || bad "item 4 E used: rc $RC"

# ---- 5b. review M2: an approval lifts no more than allow does; S1: deployment gates do not judge merge ----
M2D="$(mkfx m2 policies.json '{"actions":{"deploy":"require_approval"},"pre_deployment":[{"name":"ci","gates":["unit"],"action":"deny"}]}')"
chk "$M2D" pre_deployment '{"action":"deploy","subject":"c1"}' LOKI_POLICY_RECORD=1
M2ID="$(field "$OUT" record.id)"
(cd "$M2D" && LOKI_PROJECT_DIR="$M2D" node "$CHECK" --approve "$M2ID" --by alice >/dev/null 2>&1)
chk "$M2D" pre_deployment '{"action":"deploy","subject":"c1"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = ci ] && [ "$(field "$OUT" record.approval.by)" = alice ] && has "M2: an approved deploy is still denied by a failing deployment gate (as allow would be)" "$OUT" "covers only actions.deploy" || bad "M2 approved gate: rc $RC $(field "$OUT" reason)"
chk "$M2D" pre_deployment '{"action":"deploy","subject":"c2","passed_gates":["unit"]}' LOKI_POLICY_RECORD=1 # an approval binds to the exact inputs, so this decision carries the passed gate from the start
(cd "$M2D" && LOKI_PROJECT_DIR="$M2D" node "$CHECK" --approve "$(field "$OUT" record.id)" --by alice >/dev/null 2>&1)
chk "$M2D" pre_deployment '{"action":"deploy","subject":"c2","passed_gates":["unit"]}'
[ "$RC" = 0 ] && [ "$(field "$OUT" record.approval.by)" = alice ] && ok "M2: with the gate passed, the approval lets the deploy through" || bad "M2 gate passed: rc $RC $(field "$OUT" reason)"
M2A="$(mkfx m2allow policies.json '{"actions":{"deploy":"allow"},"pre_deployment":[{"name":"ci","gates":["unit"],"action":"deny"}]}')"
chk "$M2A" pre_deployment '{"action":"deploy"}'
[ "$RC" = 1 ] && ok "M2: the same file with actions.deploy allow is denied by the gate (the bar the approval now meets)" || bad "M2 allow baseline: rc $RC"
S1G="$(mkfx s1gates policies.json '{"actions":{"merge":"allow"},"pre_deployment":[{"name":"ci","gates":["unit"],"action":"deny"}]}')"
chk "$S1G" pre_deployment '{"action":"merge"}'
[ "$RC" = 0 ] && has "S1: a pre_deployment gate list does not deny merge (merge is not a deployment)" "$OUT" "pre_deployment gates do not apply to merge" || bad "S1 gates on merge: rc $RC $(field "$OUT" reason)"
chk "$S1G" pre_deployment '{"action":"pr"}'
[ "$RC" = 1 ] && ok "S1: the same gate list still judges pr" || bad "S1 gates on pr: rc $RC"

# ---- 6. loki merge through bin/loki ----
GHB="$T/ghbin"; mkdir -p "$GHB"
cat > "$GHB/gh" <<'EOF'
#!/usr/bin/env bash
# stub gh for the merge gate: a non-draft PR at $GH_HEAD, green checks, merges recorded in $GH_LOG
case "$1 $2" in
    "pr view") case "$*" in *isDraft*) echo false ;; *headRefOid*) echo "$GH_HEAD" ;; *url,author*) [ -n "${GH_URL-x}" ] || exit 1; printf '%s\t%s\n' "${GH_URL:-https://github.com/acme/pay/pull/5}" "${GH_AUTHOR:-octo}" ;; *reviews*) printf '%s\n' "${GH_REVIEWER:-}" ;; *headRefName*) printf '%s\n' "${GH_BRANCH:-feature/x}" ;; *) exit 1 ;; esac ;;
    "pr checks") exit 0 ;;
    "pr merge") echo "merge $*" >> "$GH_LOG"; exit 0 ;;
    *) exit 1 ;;
esac
EOF
chmod +x "$GHB/gh"
awk '/^_policy_root\(\) \{/,/^}/' "$ROOT/autonomy/loki" > "$T/root-fn.sh"
mkdir -p "$T/oldgit" # a git older than 2.31: rev-parse echoes --path-format=absolute instead of honouring it
printf '#!/usr/bin/env bash\nif [ "$3 $4" = "rev-parse --path-format=absolute" ]; then d="$2"; echo "$4"; shift 4; exec %s -C "$d" rev-parse "$@"; fi\nexec %s "$@"\n' "$(command -v git)" "$(command -v git)" > "$T/oldgit/git"; chmod +x "$T/oldgit/git"
OLD="$T/old"; mkdir -p "$OLD" # autonomy/ and src/policies/ as they were before lane A2, to compare outputs
git -C "$ROOT" archive "$BASE_SHA" autonomy providers src/policies 2>/dev/null | tar -x -C "$OLD" 2>/dev/null
HEADA=1111111111111111111111111111111111111111; HEADB=2222222222222222222222222222222222222222
merge_run() { # merge_run <repo> <head> <tree> -> MOUT (stdout+stderr), MRC; merges counted in $1/gh.log
    MOUT="$(cd "$1" && PATH="$GHB:$PATH" GH_HEAD="$2" GH_LOG="$1/gh.log" LOKI_MERGE_POLL_S=0 SKILL_DIR="$3" bash "$3/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
}
mrepo() { local d="$T/merge/$1"; mkdir -p "$d/.loki"; git -C "$d" init -q; [ -z "${2:-}" ] || printf '%s' "$2" > "$d/.loki/policies.json"; printf '%s' "$d"; }
merges() { grep -c '^merge' "$1/gh.log" 2>/dev/null || echo 0; }
if [ -s "$OLD/autonomy/loki" ]; then
    for shape in none level gates; do # gates: a pre_deployment gate list denies any action it is asked about, merge included, yet does not name merge
        pol=""; [ "$shape" = level ] && pol='{"autonomy":"execute","actions":{"pr":"allow"}}'; [ "$shape" = gates ] && pol='{"pre_deployment":[{"name":"ci","gates":["unit"]}]}'
        M="$(mrepo "new-$shape" "$pol")"; MO="$(mrepo "old-$shape" "$pol")"
        merge_run "$M" "$HEADA" "$ROOT"; NOUT="$MOUT"; NRC="$MRC"
        merge_run "$MO" "$HEADA" "$OLD"
        [ "$NOUT" = "$MOUT" ] && [ "$NRC" = "$MRC" ] && [ "$NRC" = 0 ] && [ "$(merges "$M")" = 1 ] && [ ! -e "$M/.loki/policy" ] \
            && ok "loki merge pr, policy file $shape (does not name merge): output and exit identical to $BASE_SHA ('$NOUT'), merged, nothing recorded" \
            || bad "loki merge pr ($shape): new rc $NRC '$NOUT' vs old rc $MRC '$MOUT', merges $(merges "$M")"
    done
else
    bad "cannot read autonomy/loki at $BASE_SHA for the merge comparison"
fi
M="$(mrepo deny '{"actions":{"merge":"deny"}}')"
mkdir -p "$M/.loki/runs/e10-1" # the run that sealed HEADA: its run.started change_id is the merge decision's Change (A1 lookup)
printf '{"schema":"loki.v10.receipt/1","head_sha":"%s"}\n' "$HEADA" > "$M/.loki/runs/e10-1/receipt.json"
printf '{"v":1,"seq":0,"ts":"2026-12-08T00:00:00.000Z","run":"e10-1","type":"run.started","stage":null,"data":{"change_id":"gh:acme:pay:7"}}\n' > "$M/.loki/runs/e10-1/events.jsonl"
merge_run "$M" "$HEADA" "$ROOT"
grep -q '"change_id":"gh:acme:pay:7"' "$M/.loki/policy/events.jsonl" 2>/dev/null && ok "a merge decision joins the Change of the run whose receipt sealed the PR head" || bad "merge change_id: $(tail -1 "$M/.loki/policy/events.jsonl" 2>/dev/null | head -c 300)"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "actions.merge deny: not merged, gate: policy names the rule" "$MOUT" "5: not merged, gate: policy (denied by actions.merge: actions.merge is deny; decision " \
    && grep -q '"decision":"deny"' "$M/.loki/policy/events.jsonl" && ok "the deny merge decision is recorded in .loki/policy/events.jsonl" || bad "merge deny: rc $MRC merges $(merges "$M") '$MOUT'"
M="$(mrepo appr '{"rules":[{"name":"merge-review","action":"merge","result":"require_approval"}]}')"
merge_run "$M" "$HEADA" "$ROOT"
MID="$(printf '%s' "$MOUT" | sed -n 's/.*loki policy approve \([0-9a-f]\{64\}\).*/\1/p')"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && [ -n "$MID" ] && has "require_approval: not merged, the refusal names the approve command" "$MOUT" "gate: policy (approval required by merge-review; decision " || bad "merge approval: rc $MRC '$MOUT'"
o="$(cd "$M" && LOKI_ACTOR=carol SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy approve "$MID" 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(field "$o" by)" = carol ] && ok "loki policy approve records the approval (who from LOKI_ACTOR)" || bad "loki policy approve: rc $rc $o"
merge_run "$M" "$HEADA" "$ROOT"
[ "$MRC" = 0 ] && [ "$(merges "$M")" = 1 ] && ok "after the approval the same head merges" || bad "approved merge: rc $MRC '$MOUT'"
merge_run "$M" "$HEADB" "$ROOT"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 1 ] && ok "a new head needs a new approval" || bad "new head merged without approval: rc $MRC"
# nit: a symlinked run directory is not this repository's record, so its change_id is never borrowed
M="$(mrepo symrun '{"actions":{"merge":"deny"}}')"; EXT="$T/elsewhere/e10-9"; mkdir -p "$EXT"
printf '{"schema":"loki.v10.receipt/1","head_sha":"%s"}\n' "$HEADA" > "$EXT/receipt.json"
printf '{"v":1,"seq":0,"ts":"2026-12-08T00:00:00.000Z","run":"e10-9","type":"run.started","stage":null,"data":{"change_id":"gh:evil:1"}}\n' > "$EXT/events.jsonl"
mkdir -p "$M/.loki/runs" && ln -s "$EXT" "$M/.loki/runs/e10-9"
merge_run "$M" "$HEADA" "$ROOT"
grep -q '"change_id":"gh:evil:1"' "$M/.loki/policy/events.jsonl" && bad "nit: a symlinked run directory lent its change_id" || ok "nit: a symlinked run directory is skipped by the change_id lookup"

# review M6 (merge): the repository is the pull request's, not the checkout's origin
M="$(mrepo fork '{"rules":[{"name":"pay","action":"merge","repo":"acme/pay","result":"deny"}]}')"
git -C "$M" remote add origin https://github.com/me/pay.git
merge_run "$M" "$HEADA" "$ROOT"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M6: a fork origin does not dodge a repo deny: merge reads the pull request's repository" "$MOUT" "denied by pay" || bad "M6 fork: rc $MRC '$MOUT'"
grep -q '"repo":"acme/pay"' "$M/.loki/policy/events.jsonl" && grep -q '"pr_author":"octo"' "$M/.loki/policy/events.jsonl" && ok "M6: the decision inputs carry the PR repository and author" || bad "M6 inputs: $(tail -1 "$M/.loki/policy/events.jsonl" | head -c 300)"
M="$(mrepo forkok '{"rules":[{"name":"pay","action":"merge","repo":"acme/pay","result":"deny"}]}')"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_URL=https://github.com/acme/web/pull/9 LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 0 ] && ok "M6: a pull request in another repository is not denied by the acme/pay rule" || bad "M6 other repo: rc $MRC '$MOUT'"
M="$(mrepo nofacts '{"rules":[{"name":"pay","action":"merge","repo":"acme/pay","result":"deny"}]}')"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_URL= LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && has "M6: when gh cannot name the pull request's repository, a repo deny still applies" "$MOUT" "could not be resolved" || bad "M6 no facts: rc $MRC '$MOUT'"

M="$(mrepo forkfail '{"rules":[{"name":"pay","action":"merge","repo":"acme/pay","result":"deny"}]}')"
git -C "$M" remote add origin https://github.com/me/pay.git
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_URL= LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "item 6: gh cannot read the pull request and the origin is a fork: the repo deny still applies (unresolved, not the origin)" "$MOUT" "could not be resolved" || bad "item 6 fork with unreadable PR: rc $MRC '$MOUT'"

# guard review 4: a merge or deploy decision a local approval can answer says, when it is made, that a local approval is same-machine evidence
M="$(mrepo note '{"actions":{"merge":"require_approval"}}')"
merge_run "$M" "$HEADA" "$ROOT"
[ "$MRC" = 1 ] && has "G4: the merge refusal says a local approval is same-machine evidence" "$MOUT" "a local approval (loki policy approve) is same-machine evidence" || bad "G4 merge note: rc $MRC '$MOUT'"
o="$(cd "$T/fx/prappr" && LOKI_PROJECT_DIR="$T/fx/prappr" node "$CHECK" pre_deployment '{"action":"pr"}' 2>&1 >/dev/null)"
case "$o" in *same-machine*) bad "G4: a pr decision printed the merge/deploy note" ;; *) ok "G4: the note is for merge and deploy only (pr stays as it was)" ;; esac

# review M1d: approval_source github_review is answered only by an approving review on the head by someone other than the author (stub gh)
GHR='{"rules":[{"name":"two-person","action":"merge","result":"require_approval","approval_source":"github_review"}]}'
M="$(mrepo ghnone "$GHR")"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_REVIEWER= LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M1d: no approving review: refused, naming the GitHub review it needs" "$MOUT" "an approving GitHub review of head 111111111111 by someone other than the pull request author" || bad "M1d none: rc $MRC '$MOUT'"
GHID="$(sed -n 's/.*"type":"policy.decided".*"id":"\([0-9a-f]\{64\}\)".*/\1/p' "$M/.loki/policy/events.jsonl" | tail -1)"
o="$(cd "$M" && LOKI_PROJECT_DIR="$M" node "$CHECK" --approve "$GHID" --by alice 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "M1d: a local approval is refused for a github_review rule" "$o" "a local approval does not count" || bad "M1d local: rc $rc $o"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_REVIEWER=octo GH_AUTHOR=octo LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && ok "M1d: a review by the pull request's own author does not count" || bad "M1d self-review: rc $MRC '$MOUT'"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" GH_REVIEWER=rev2 GH_AUTHOR=octo LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 0 ] && [ "$(merges "$M")" = 1 ] && grep -q '"type":"approval.recorded".*"approver":"rev2","via":"github"' "$M/.loki/policy/events.jsonl" \
    && ok "M1d: an approving review by a second account merges, recorded as approval.recorded via github" || bad "M1d review: rc $MRC '$MOUT'"
chk "$M" pre_deployment "{\"action\":\"merge\",\"subject\":\"$HEADA\",\"pr_author\":\"octo\",\"github_review\":{\"by\":\"rev2\",\"head\":\"$HEADB\"}}"
[ "$RC" = 2 ] && has "M1d: the engine refuses a review of another head" "$OUT" "it reviewed another head" || bad "M1d other head: rc $RC"

# review M5: the policy at the repository top decides wherever merge or loki policy runs
M="$(mrepo subdir '{"actions":{"merge":"deny"}}')"; mkdir -p "$M/sub/deeper"
MOUT="$(cd "$M/sub/deeper" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M5: a deny file at the repository top refuses merge run from a subdirectory" "$MOUT" "gate: policy (denied by actions.merge" && [ -s "$M/.loki/policy/events.jsonl" ] && [ ! -e "$M/sub/deeper/.loki/policy" ] && ok "M5: the decision is recorded at the top" || bad "M5 subdir merge: rc $MRC '$MOUT'"
o="$(cd "$M/sub" && SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy check merge 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "M5: loki policy check from a subdirectory reads the top policy" "$o" "rule: actions.merge" || bad "M5 subdir check: rc $rc $o"

# review M4: a policies file that cannot be evaluated refuses the merge (fail closed, as pr and deploy), and the refusal is recorded
M="$(mrepo broken '{"actions": ')"
merge_run "$M" "$HEADA" "$ROOT"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M4: a broken policies file refuses merge pr" "$MOUT" "5: not merged, gate: policy (policies file cannot be evaluated: Policy file present but could not be loaded" \
    && grep -q '"rule":"policy-file","decision":"deny"' "$M/.loki/policy/events.jsonl" && ok "M4: the refusal is recorded as a policy-file deny" || bad "M4 broken merge pr: rc $MRC merges $(merges "$M") '$MOUT'"
o="$(cd "$M" && printf '5\n' > .loki/merge-queue && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge run 2>&1)"
[ "$(merges "$M")" = 0 ] && has "M4: merge run shows the refusal instead of hiding it" "$o" "gate: policy (policies file cannot be evaluated" || bad "M4 merge run: merges $(merges "$M") '$o'"
NOCJ="$T/nocheckjs"; mkdir -p "$NOCJ/autonomy" && cp -R "$ROOT/autonomy/." "$NOCJ/autonomy/" && cp -R "$ROOT/providers" "$NOCJ/providers"
M="$(mrepo nocheck '{"actions":{"merge":"allow"}}')"
merge_run "$M" "$HEADA" "$NOCJ"
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M4: check.js missing refuses merge" "$MOUT" "policies file cannot be evaluated: src/policies/check.js is missing" || bad "M4 no check.js: rc $MRC '$MOUT'"
awk '/^_policy_files_present\(\) \{/,/^}/; /^_policy_checkjs\(\) \{/,/^}/; /^_merge_policy_refusal\(\) \{/,/^}/' "$ROOT/autonomy/loki" > "$T/mpr.sh"
mkdir -p "$T/emptybin"; M="$(mrepo nonode '{"actions":{"merge":"allow"}}')"
o="$(cd "$M" && PATH="$T/emptybin" /bin/bash -c '. "$1"; _merge_policy_refusal 5 "$2"; echo " rc=$?"' _ "$T/mpr.sh" "$HEADA" 2>&1)"
has "M4: node missing refuses merge" "$o" "policies file cannot be evaluated: node is unavailable rc=1"
o="$(cd "$M" && LOKI_POLICY_REQUIRE_NODE=0 PATH="$T/emptybin" /bin/bash -c '. "$1"; _merge_policy_refusal 5 "$2"; echo " rc=$?"' _ "$T/mpr.sh" "$HEADA" 2>&1)"
has "M4: LOKI_POLICY_REQUIRE_NODE=0 skips enforcement when node is missing, with a note (as the PR gate does)" "$o" "policy NOT evaluated: node unavailable, enforcement skipped (LOKI_POLICY_REQUIRE_NODE=0)"
case "$o" in *" rc=0"*) ok "M4: ... and the merge goes on (rc 0)" ;; *) bad "M4 REQUIRE_NODE=0: $o" ;; esac
SLOW="$T/slowtree"; mkdir -p "$SLOW/src/policies" "$SLOW/autonomy" && cp -R "$ROOT/autonomy/." "$SLOW/autonomy/" && cp -R "$ROOT/providers" "$SLOW/providers"
printf 'setTimeout(()=>{},60000);\n' > "$SLOW/src/policies/check.js"
M="$(mrepo slow '{"actions":{"merge":"allow"}}')"
MOUT="$(cd "$M" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" LOKI_MERGE_POLL_S=0 LOKI_POLICY_TIMEOUT_S=2 SKILL_DIR="$SLOW" bash "$SLOW/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "M4: a policy check that runs past its limit refuses merge" "$MOUT" "the policy check ran past 2 s" || bad "M4 timeout: rc $MRC '$MOUT'"
o="$(cd "$SC" && SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy check merge 2>&1)"; rc=$?
[ "$rc" = 2 ] && has "loki policy check merge prints the decision" "$o" "rule: high-risk-merge-needs-approval" || bad "policy check: rc $rc $o"
o="$(cd "$T/fx/none" && SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy check merge 2>&1)"; rc=$?
[ "$rc" = 0 ] && has "loki policy check with no file says nothing changes" "$o" "merge decides as it does without policy" || bad "policy check no file: rc $rc $o"

# ---- 6b. review M1e, S2, nit: the help and the wiki say what each approval proves and what is enforced ----
o="$(SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy help 2>&1)"
has "M1e: loki policy help says what a local approval proves" "$o" "same-machine evidence that this"
has "G4: loki policy help says a local approval is not a second-person control" "$o" "NOT a second-person control"
has "M1e: loki policy help says what a GitHub review proves" "$o" "second GitHub account approved"
W="$(cat "$ROOT/wiki/Enterprise.md")"
has "M1e: the wiki says what a local approval proves" "$W" "it proves that this machine's signing key signed it"
has "G4: the wiki states the guard is not a security boundary" "$W" "That guard is not a security boundary"
has "G4: the wiki gives the confirmed LOKI_E10_STAGE= bypass" "$W" "both guards allow that command. A local approval is same-machine evidence, not proof against the build session itself; approval_source: github_review is the control that does not depend on the machine."
has "item 7: the wiki states where uses are kept and the bound" "$W" "this stops a file edit and a copied checkout, not a build session that sets out to defeat it"
has "G4: loki policy help gives the confirmed bypass and the control that does not depend on the machine" "$(SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy help 2>&1 | tr -s ' \n' ' ')" "the control that does not depend on the machine"
has "M1e: the wiki says what a GitHub review proves" "$W" "It proves that a second GitHub account approved"
has "S2: the wiki says run, spend and incident are evaluated on request only" "$W" "run, spend and incident are evaluated on request only"
grep -q 'token-budget' "$ROOT/wiki/Enterprise-Setup.md" && bad "nit: wiki/Enterprise-Setup.md still shows a token-budget entry no caller evaluates" || ok "nit: no token-budget example that nothing evaluates"

# ---- 7. deploy refusal ----
# The refusal is now the TypeScript gate (loki-ts/src/ship/gate.ts policyRefusal, `loki internal deploy-policy`); the base's bash function is the reference.
fnx() { awk '/^_policy_root\(\) \{/,/^}/; /^_policy_files_present\(\) \{/,/^}/; /^_policy_checkjs\(\) \{/,/^}/; /^_policy_out_field\(\) \{/,/^}/; /^_policy_ctx\(\) \{/,/^}/; /^_deploy_policy_refusal\(\) \{/,/^}/' "$1"; }
fnx "$OLD/autonomy/loki" > "$T/deploy-old.sh"
depts() { bun "$ROOT/loki-ts/src/cli.ts" internal deploy-policy "$1" 2>/dev/null; }
dep() { if [ "$1" = ts ]; then depts "$2"; else bash -c '. "$1"; SKILL_DIR="$2"; _deploy_policy_refusal "$3"' _ "$1" "${3:-$ROOT}" "$2" 2>/dev/null; fi; } # dep <ts | old functions file> <repo> [skill dir]
same=0; total=0
for name in none propose execute operate prdeny prappr depallow badval badlevel broken yaml preexec mergename; do
    d="$T/fx/$name"; git -C "$d" init -q 2>/dev/null
    n="$(dep ts "$d")"; o="$(dep "$T/deploy-old.sh" "$d" "$OLD")"; total=$((total + 1))
    # review S5: an approval refusal now ends with the decision id and the approve command; everything before it is unchanged
    case "$o" in "policy requires approval for deploy:"*) n="$(printf '%s' "$n" | sed -E 's/; decision [0-9a-f]{12}; record it with: loki policy approve [0-9a-f]{64}( \(a local approval .*\))?$//')" ;; esac
    if [ "$n" = "$o" ]; then same=$((same + 1)); else bad "deploy refusal for $name differs: new '$n' old '$o'"; fi
done
[ "$same" = "$total" ] && ok "deploy refusal text equals $BASE_SHA for all $total policy file shapes (an approval refusal adds only the decision id and approve command)"
has "S5: a deploy that needs approval prints the decision id and the approve command" "$(dep ts "$T/fx/yaml")" "; record it with: loki policy approve "
has "G4: the deploy refusal says it too" "$(dep ts "$T/fx/yaml")" "same-machine evidence"
grep -q '"action":"deploy"' "$T/fx/depallow/.loki/policy/events.jsonl" 2>/dev/null && ! [ -e "$T/fx/none/.loki/policy" ] \
    && ok "deploy records its named decision; with no file nothing is recorded" || bad "deploy decision recording"
DR="$(mkfx deployrule policies.json '{"rules":[{"name":"pay-deploys","action":"deploy","repo":"acme/*","result":"allow"}]}')"
git -C "$DR" init -q; git -C "$DR" remote add origin https://github.com/acme/pay.git
[ -z "$(dep ts "$DR")" ] && ok "a matching scoped allow rule is explicit deploy permission" || bad "deploy rule: '$(dep ts "$DR")'"
git -C "$DR" remote set-url origin https://github.com/other/pay.git
has "a scoped deploy rule that does not match still needs explicit permission" "$(dep ts "$DR")" "policy file sets no autonomy/actions.deploy for deploy"

# ---- 7b. deploy targets: a person's yes for each, asked once (#915) ----
TB="$T/tbin"; mkdir -p "$TB"; printf '#!/usr/bin/env bash\necho "$*" >> "%s"\necho http://127.0.0.1:9\n' "$T/tvercel.log" > "$TB/vercel"; chmod +x "$TB/vercel"
TG="$T/target"; mkdir -p "$TG/public"; printf '{"name":"t","version":"1.0.0","scripts":{"start":"node server.js"}}\n' > "$TG/package.json"; printf 'x\n' > "$TG/public/a.txt"; : > "$TG/next.config.js"
printf '%s\n' 'const h=require("http");h.createServer((q,r)=>{const path=q.url.split("?")[0];if(path==="/")return r.end("the app");r.statusCode=404;r.end("none")}).listen(process.env.PORT||3000)' > "$TG/server.js" # it starts here, so the safety list can be read before a preview (#912)
git -C "$TG" init -q; git -C "$TG" config user.email t@example.com; git -C "$TG" config user.name t; git -C "$TG" add -A; git -C "$TG" commit -qm init
tdep() { : > "$T/tvercel.log"; OUT="$(cd "$TG" && PATH="$TB:$PATH" LOKI_DEPLOY_HEALTH_ATTEMPTS=1 bun "$ROOT/loki-ts/src/cli.ts" deploy --execute --no-clip "$@" 2>&1 </dev/null)"; RC=$?; }
pol() { (cd "$TG" && SKILL_DIR="$ROOT" LOKI_ACTOR=dana bash "$ROOT/autonomy/loki" policy "$@" 2>&1); }
for dest in preview staging production; do
    tdep --destination "$dest"
    [ "$RC" = 1 ] && [ ! -s "$T/tvercel.log" ] && grep -q "nobody has said yes to the deploy target vercel-$dest yet: run .loki policy approve deploy:vercel-$dest. once" <<< "$OUT" && ok "7b a $dest deploy with no recorded yes is refused, names the target and how to say yes, and runs nothing" || bad "7b no yes for $dest: rc $RC $OUT"
done
o="$(cd "$TG" && LOKI_E10_STAGE=implement SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy approve deploy:vercel-preview --by x 2>&1)"; r1=$?
o2="$(cd "$TG" && LOKI_E10_STAGE=implement LOKI_PROJECT_DIR="$TG" node "$CHECK" --approve deploy:vercel-preview --by x 2>&1)"; r2=$?
[ "$r1$r2" = 11 ] && [ ! -e "$TG/.loki/policies.json" ] && ok "7b a build session cannot say yes for the person" || bad "7b session yes: $r1 $o / $r2 $o2"
pol approve deploy:vercel-preview >/dev/null; at1="$(cat "$TG/.loki/policies.json")"; pol approve deploy:vercel-preview >/dev/null
[ "$(field "$at1" deploy_targets.vercel-preview.by)" = dana ] && [ "$(cat "$TG/.loki/policies.json")" = "$at1" ] && ok "7b the yes is kept in .loki/policies.json with who and when, and a second yes changes nothing" || bad "7b record: $at1"
tdep --destination preview
[ "$RC" = 4 ] && [ "$(cat "$T/tvercel.log")" = "--yes" ] && grep -q "Label: preview of an unproven build" <<< "$OUT" && ok "7b with its yes, a preview of a build with no receipt is made and labelled a preview of an unproven build" || bad "7b unproven preview: rc $RC $OUT"
pol approve deploy:vercel-production >/dev/null; tdep
[ "$RC" = 1 ] && [ ! -s "$T/tvercel.log" ] && grep -q "no receipt for this commit" <<< "$OUT" && ! grep -q "nobody has said yes" <<< "$OUT" && ok "7b production with its yes and no VERIFIED receipt is still refused" || bad "7b production unproven: rc $RC $OUT"
chk "$TG" pre_deployment '{"action":"pr","subject":"r1"}'
[ "$OUT" = '{"allowed":true,"decision":"ALLOW","reason":"No policies configured","requiresApproval":false,"violations":[]}' ] && [ -z "$(dep ts "$TG")" ] && ok "7b a file that holds only the yes sets no policy" || bad "7b yes-only file: $OUT / $(dep ts "$TG")"
mkdir -p "$T/gdata"; printf '{"autonomy":"propose"}' > "$T/gdata/policies.json"
chk "$TG" pre_deployment '{"action":"pr"}' LOKI_DATA_DIR="$T/gdata"
[ "$RC" = 1 ] && has "7b the global policy still decides under a yes-only file" "$OUT" "autonomy propose does not permit pr" || bad "7b global: rc $RC $OUT"
o="$(bash -c '. "$1"; SKILL_DIR="$2"; _policy_files_present "$3" && echo a policy || echo none' _ <(awk '/^_policy_root\(\) \{/,/^}/; /^_policy_files_present\(\) \{/,/^}/' "$ROOT/autonomy/loki") "$ROOT" "$TG" 2>&1)"
o2="$(bash -c '. "$1"; SKILL_DIR="$2"; _policy_files_present "$3" && echo a policy || echo none' _ <(awk '/^_policy_root\(\) \{/,/^}/; /^_policy_files_present\(\) \{/,/^}/' "$ROOT/autonomy/loki") "$ROOT" "$T/fx/operate" 2>&1)"
[ "$o|$o2" = "none|a policy" ] && ok "7b loki merge, too, reads a yes-only file as no policy, and any other as one" || bad "7b merge reads the yes-only file as: $o / $o2"
YB="$(mkfx target-both policies.yaml $'actions:\n  deploy: deny\n')"; printf '%s' "$at1" > "$YB/.loki/policies.json"; chk "$YB" pre_deployment '{"action":"deploy","subject":"h"}'
[ "$RC" = 1 ] && LOKI_PROJECT_DIR="$YB" node "$CHECK" --target-yes vercel-preview >/dev/null 2>&1 && ok "7b a yes-only policies.json beside a policies.yaml hides nothing: the YAML deny still decides, and the yes is read" || bad "7b both files: rc $RC $OUT"
YT="$(mkfx target-yaml policies.yaml $'autonomy: operate\n')"; o="$(LOKI_PROJECT_DIR="$YT" node "$CHECK" --approve deploy:vercel-preview --by dana 2>&1)"; rc=$?
[ "$rc" = 1 ] && [ ! -e "$YT/.loki/policies.json" ] && grep -q "Add these lines to it" <<< "$o" && ok "7b a YAML policy file is not rewritten: the lines to add are printed" || bad "7b yaml: rc $rc $o"
printf '\n%s\n' "$(sed -n '/^deploy_targets:/,$p' <<< "$o")" >> "$YT/.loki/policies.yaml"
LOKI_PROJECT_DIR="$YT" node "$CHECK" --target-yes vercel-preview >/dev/null 2>&1 && ok "7b those lines, added by hand, are the yes" || bad "7b yaml lines are not read: $(cat "$YT/.loki/policies.yaml")"
chk "$(mkfx target-bad policies.json '{"autonomy":"operate","deploy_targets":{"vercel-preview":true}}')" pre_deployment '{"action":"deploy"}'
[ "$RC" = 1 ] && has "7b a yes with no name and time is an error, not a yes" "$OUT" "deploy_targets.vercel-preview must hold by" || bad "7b malformed: rc $RC $OUT"
if node - "$ROOT/src/policies/engine.js" "$(mkfx image-signer none '')" <<'NODE'
const { PolicyEngine } = require(process.argv[2]);
const dir = process.argv[3];
const assert = require('node:assert/strict');
const image_signer = 'ab'.repeat(32);
const image = 'registry.example:5000/team/app:{commit}';
function read(overrides, provider = 'kubernetes') {
  const kubernetes = { namespace: 'app-{environment}', deployment: 'web', image, image_signer, ...overrides };
  const target = { name: 'web', environments: ['preview', 'production'], provider, kubernetes };
  require('fs').writeFileSync(dir + '/.loki/policies.json', JSON.stringify({ production: { targets: [target] } }));
  return new PolicyEngine(dir).production().targets[0].kubernetes;
}
assert.equal(read({}).image_signer, image_signer);
assert.equal(read({ image_signer: undefined, image: 'app:{environment}-{commit}' }).image, 'app:{environment}-{commit}');
for (const key of [null, 42, '0'.repeat(64), image_signer.toUpperCase(), image_signer.slice(1)])
  assert.throws(() => read({ image_signer: key }), /image_signer/);
for (const bad of ['app:{commit}', 'team/app:{commit}', 'r.io/App:{commit}', 'r.io/a:{commit}-x',
  'r.io/a@sha256:{commit}', 'r.io/a/{environment}:{commit}', 'r.io/a :{commit}', 'r.io:65536/a:{commit}'])
  assert.throws(() => read({ image: bad }), /kubernetes.image/);
assert.throws(() => read({}, 'rehearsal'), /image_signer requires provider kubernetes/);
NODE
then ok "7b Kubernetes image signer pins a key and a registry repository"
else bad "7b Kubernetes image signer policy"
fi
grep -q "preview of an unproven build" "$ROOT/docs/DEPLOY-PLAN.md" && grep -q "deploy_targets" "$ROOT/docs/DEPLOY-PLAN.md" && ok "7b docs/DEPLOY-PLAN.md states the preview rule and the yes" || bad "7b docs/DEPLOY-PLAN.md does not state the rule"

# ---- 8. engine10 PR gate ----
cat > "$T/gate.ts" <<'EOF'
const { prGate, policyGate } = await import(process.argv[2] + "/loki-ts/src/util/run_outputs.ts");
const [dir, runId] = [process.argv[3], process.argv[4]];
const g = await prGate(dir, runId);
console.log(JSON.stringify({ g: { ...g, policy: g.policy ? { decision: g.policy.decision, rule: g.policy.rule, subject: g.policy.inputs.subject, id: g.policy.id, approval: g.policy.approval ?? null } : undefined }, raw: policyGate(dir, "pr") }));
EOF
gate() { (cd "$1" && bun "$T/gate.ts" "$ROOT" "$1" "$2" 2>/dev/null); }
o="$(gate "$T/fx/none" run-x)"
[ "$o" = '{"g":{"draft":false},"raw":{"decision":"allow","reason":"no policy file"}}' ] && ok "PR gate, no policy file: unchanged, no record ($o)" || bad "PR gate no file: $o"
o="$(gate "$T/fx/prappr" run-x)"
[ "$(field "$o" g.draft)" = true ] && [ "$(field "$o" g.policy.decision)" = require_approval ] && [ "$(field "$o" g.policy.rule)" = actions.pr ] && [ "$(field "$o" g.policy.subject)" = run-x ] \
    && ok "PR gate, actions.pr require_approval: draft PR with a record bound to the run id" || bad "PR gate approval: $o"
PID="$(field "$o" g.policy.id)"
# the supervisor writes the record as policy.decided into the run log; approve finds it there
mkdir -p "$T/fx/prappr/.loki/runs/run-x"
printf '{"v":1,"seq":0,"ts":"2026-12-08T00:00:00.000Z","run":"run-x","type":"policy.decided","stage":"pr","data":{"id":"%s","action":"pr","decision":"require_approval","policy_revision":"%s"}}\n' "$PID" "$(sha_file "$T/fx/prappr/.loki/policies.json")" > "$T/fx/prappr/.loki/runs/run-x/events.jsonl"
o="$(cd "$T/fx/prappr" && LOKI_PROJECT_DIR="$T/fx/prappr" node "$CHECK" --approve "$PID" --by dana 2>&1)"; rc=$?
[ "$rc" = 0 ] && ok "approve finds a PR decision in the run log" || bad "approve PR decision: rc $rc $o"
o="$(gate "$T/fx/prappr" run-x)"
[ "$(field "$o" g.draft)" = false ] && [ "$(field "$o" g.policy.approval.by)" = dana ] && ok "PR gate: the approved decision for this run opens a ready PR" || bad "PR gate approved: $o"
o="$(gate "$T/fx/prappr" run-y)"
[ "$(field "$o" g.draft)" = true ] && ok "PR gate: another run id is still a draft" || bad "PR gate other run: $o"
o="$(gate "$T/fx/prdeny" run-x)"
has "PR gate, actions.pr deny: no PR, with a deny record" "$o" '"deny":"PR not opened: policy denied (actions.pr is deny)"'
[ "$(field "$o" g.policy.decision)" = deny ] || bad "PR gate deny record: $o"

# ---- 10. budgets as policy (lane B3): the run start check (loki-ts e10ext/budget_cap.ts budgetStart, called on the resolveCap line of
# engine10/supervisor.ts main) against an in-memory Control Plane reached through a fetch stub that counts requests. Runs are ingested with
# started_at one second ago, so they are in today's UTC day. Repos: acme/api and acme/web in organisation acme; team t1 = api, web; team
# t2 = web; team t3 has none. Planted defects (each reverted, each turns its legs red; run 2026-12-09):
#   P20. engine.js _evaluateBudgets: compare used > limit (not >=): the at-the-limit legs (dollars, runs) allow.
#   P21. routes/cost.ts /v1/cost/usage: a team scope reads the organisation's repositories: the t2-not-applicable and scope-block legs deny.
#   P22. budget_cap.ts budgetStart: drop LOKI_E10_BUDGET_UNMETERED on the offline path: the offline leg fails.
#   P23. budget_cap.ts policiesMentionBudgets: always true: the nothing-declared legs see a node process (a missing check.js denies).
cat > "$T/budget.ts" <<'EOF'
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [root, base] = [process.argv[2]!, process.argv[3]!];
const { createApp } = await import(join(root, "packages/control-plane/src/server/app.ts"));
const { runTenancyCommand } = await import(join(root, "packages/control-plane/src/db/tenancy.ts"));
const { budgetStart } = await import(join(root, "loki-ts/src/e10ext/budget_cap.ts"));
const { app, db } = createApp({ dbPath: ":memory:" });
const quiet = { out: () => {}, err: (s: string) => process.stdout.write(`FAIL tenancy setup: ${s}`) };
for (const a of ["org create acme", "org repos acme --add acme/api,acme/web", "team create acme t1", "team create acme t2", "team create acme t3", "team repos acme t1 acme/api acme/web", "team repos acme t2 acme/web"]) runTenancyCommand(db, a.split(" "), quiet);
const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const ingest = async (id: string, repo: string, usd: number | null, tokens: number, ago = 1000) => {
  const ev = (seq: number, type: string, data: Record<string, unknown>) => ({ v: 1, seq, ts: at(ago - seq), run: id, type, stage: seq ? "implement" : null, data });
  const events = [ev(0, "run.started", { origin_repo: repo, provider: "claude", model: "sonnet" }), ev(1, "cost", { session_id: "s", model: "sonnet", ...(usd === null ? {} : { usd }), input_tokens: tokens, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 })];
  const r = await app.request("/v1/ingest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "b3", run_id: id, events }) });
  if (r.status !== 200) console.log(`FAIL ingest ${id}: ${r.status}`);
};
await ingest("api-1", "acme/api", 0.3, 100); await ingest("api-2", "acme/api", 0.2, 50); await ingest("web-1", "acme/web", null, 40);
await ingest("api-old", "acme/api", 9, 9000, 40 * 86400e3); // 40 days ago: outside every day, week and month window
let requests = 0, capAsked = 0;
const fetchImpl = (async (u: string, init?: RequestInit) => { const x = new URL(u); if (x.pathname === "/v1/caps/check") capAsked++; else requests++; /* #862: an admin's cap is asked at every start; the policy budgets of these legs are not it */ return app.request(x.pathname + x.search, init); }) as unknown as typeof fetch;
const down = (async () => { requests++; throw new Error("connect ECONNREFUSED"); }) as unknown as typeof fetch;
const repo = (name: string, policy: string | null, origin: string | null) => {
  const d = join(base, name); mkdirSync(join(d, ".loki"), { recursive: true });
  execFileSync("git", ["init", "-q", d]); if (origin) execFileSync("git", ["-C", d, "remote", "add", "origin", origin]);
  if (policy !== null) writeFileSync(join(d, ".loki", "policies.json"), policy);
  return d;
};
const B = (b: Record<string, unknown>[]) => JSON.stringify({ budgets: b });
const decisions = (d: string) => { const f = join(d, ".loki", "policy", "events.jsonl"); return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "policy.decided" && e.data.action === "spend").map((e) => e.data) : []; };
const run = async (d: string, o: { cap?: number; env?: Record<string, string>; f?: typeof fetch; checkJs?: string } = {}) => {
  const cap = { usd: o.cap ?? 0, source: "default" as string }, env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: process.env.HOME, ...(o.f === undefined ? { LOKI_CONTROL_URL: "http://cp.invalid" } : {}), ...o.env };
  let err = ""; const w = process.stderr.write.bind(process.stderr); requests = 0; capAsked = 0;
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => { err += s; return true; };
  let code: number | null; try { code = await budgetStart(d, "run-b3", cap as never, env, { fetchImpl: o.f ?? fetchImpl, ...(o.checkJs ? { checkJs: o.checkJs } : {}) }); } finally { (process.stderr as unknown as { write: typeof w }).write = w; }
  return { code, cap, err, env, requests, capAsked, rec: decisions(d) };
};
const leg = (name: string, cond: boolean, detail: unknown) => console.log(`${cond ? "PASS" : "FAIL"} ${name}${cond ? "" : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
const API = "https://github.com/acme/api.git", WEB = "git@github.com:acme/web.git";

// nothing declared: no file, and a file without budgets; a missing check.js proves no node process ran
for (const [n, pol] of [["none", null], ["nobudget", JSON.stringify({ autonomy: "execute", actions: { pr: "require_approval" } })]] as const) {
  const r = await run(repo(`b-${n}`, pol, API), { cap: 2, checkJs: "/nonexistent/check.js" });
  leg(`nothing declared (${n}): no budget read, only the one question whether an admin set a cap, no output, no record, cap and env untouched`, r.code === null && r.requests === 0 && r.capAsked === 1 && r.err === "" && r.rec.length === 0 && r.cap.usd === 2 && r.cap.source === "default" && r.env.LOKI_E10_BUDGET_UNMETERED === undefined, r);
}
let r = await run(repo("b-room", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 1 }]), API));
leg("repo budget with room: allowed, one request, the per-run cap becomes the $0.50 headroom, decision recorded allow", r.code === null && r.requests === 1 && r.cap.usd === 0.5 && r.cap.source === "budget" && r.rec.length === 1 && r.rec[0].decision === "allow" && r.rec[0].rule === "budgets", r);
r = await run(repo("b-room2", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 1 }]), API), { cap: 0.2 });
leg("repo budget with room and a smaller per-run cap: the cap stays $0.20 (min of the two)", r.code === null && r.cap.usd === 0.2 && r.cap.source === "default", r);
r = await run(repo("b-at", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 0.5 }]), API));
leg("repo budget at its dollar limit: start denied (exit 3) naming the budget, used, limit and reset; decision recorded deny", r.code === 3 && /run not started: budget api-day \(repo acme\/api, day\): \$0\.50 used of \$0\.50; resets \d{4}-\d\d-\d\dT00:00:00\.000Z/.test(r.err) && r.rec[0]?.decision === "deny" && r.rec[0]?.rule === "budget:api-day", r);
r = await run(repo("b-runs", B([{ name: "api-runs", repo: "acme/api", period: "month", max_runs: 2 }]), API));
leg("repo run-count budget at 2 of 2 (the 40-day-old run is outside the month): denied", r.code === 3 && /2 runs started of 2/.test(r.err), r);
r = await run(repo("b-tok", B([{ name: "api-tok", repo: "acme/api", period: "week", max_tokens: 151 }]), API));
leg("token budget below its limit (150 of 151): allowed", r.code === null && r.rec[0]?.decision === "allow", r);
r = await run(repo("b-other", B([{ name: "web-day", repo: "acme/web", period: "day", max_usd: 0 }]), API));
leg("a budget for another repository does not apply: allowed, no request, nothing recorded", r.code === null && r.requests === 0 && r.rec.length === 0, r);
r = await run(repo("b-sub", B([{ name: "acme-subs", org: "acme", period: "day", max_usd: 0.5 }]), WEB));
leg("organisation budget counts every acme repository and says unpriced runs are not in the dollar figure", r.code === 3 && /\$0\.50 used of \$0\.50 \(1 unpriced run\(s\) are not in the dollar figure\)/.test(r.err), r);
r = await run(repo("b-subruns", B([{ name: "acme-runs", org: "acme", period: "day", max_runs: 3 }]), WEB));
leg("organisation run budget counts the subscription run (3 of 3): denied", r.code === 3 && /3 runs started of 3/.test(r.err), r);
r = await run(repo("b-t1", B([{ name: "t1", org: "acme", team: "t1", period: "day", max_tokens: 190 }]), API));
leg("team budget: t1 holds api and web, 190 tokens of 190: denied", r.code === 3 && /budget t1 \(org acme, team t1, day\): 190 tokens used of 190/.test(r.err), r);
r = await run(repo("b-t2", B([{ name: "t2", org: "acme", team: "t2", period: "day", max_runs: 1 }]), API));
leg("team budget for a team without this repository (server list): not applicable, allowed", r.code === null && r.rec[0]?.decision === "allow" && r.rec[0]?.budgets?.[0]?.state === "not_applicable", r);
r = await run(repo("b-scope", JSON.stringify({ scope: { team: "t2" }, budgets: [{ name: "t1", org: "acme", team: "t1", period: "day", max_runs: 1 }, { name: "t2", org: "acme", team: "t2", period: "day", max_runs: 0 }] }), API));
leg("a checkout scope block naming team t2 decides nothing: t1 (server: holds api) denies, t2 (server: does not) is not applied", r.code === 3 && /budget t1 /.test(r.err) && !/budget t2 /.test(r.err) && r.rec[0]?.budgets?.[1]?.state === "not_applicable", r);
r = await run(repo("b-t3", B([{ name: "t3", org: "acme", team: "t3", period: "day", max_usd: 100 }]), API));
leg("team with no repositories: denied as not determinable, never read as zero", r.code === 3 && /usage not determinable: team acme\/t3 has no repositories/.test(r.err), r);
r = await run(repo("b-down", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 100 }, { name: "acme-m", org: "acme", period: "month", max_runs: 99 }]), API), { f: down, env: { LOKI_CONTROL_URL: "http://127.0.0.1:9" } });
leg("Control Plane down: denied naming the budget that could not be checked, decision recorded deny", r.code === 3 && /budget api-day .*could not be read \(the Control Plane did not answer/.test(r.err) && r.rec[0]?.decision === "deny", r);
r = await run(repo("b-nocp", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 100 }]), API), { f: down, env: { LOKI_CONTROL: "0" } });
leg("no Control Plane configured: denied (no zero read)", r.code === 3 && /no Control Plane is reachable/.test(r.err) && r.requests === 0, r);
r = await run(repo("b-off", B([{ name: "api-day", repo: "acme/api", period: "day", max_usd: 0.5 }]), API), { f: down, cap: 3, env: { LOKI_BUDGET_OFFLINE: "1" } });
leg("LOKI_BUDGET_OFFLINE=1: started under the per-run cap only, one stderr line, no request, recorded allow with the budget unchecked, run.started marked unmetered", r.code === null && r.requests === 0 && r.cap.usd === 3 && r.err.split("\n").filter(Boolean).length === 1 && /^loki: started without reading what was spent, as you set it \(api-day not checked\); the per-run cap is the only limit$/.test(r.err.trim()) && r.rec[0]?.decision === "allow" && r.rec[0]?.budgets?.[0]?.state === "unchecked" && r.env.LOKI_E10_BUDGET_UNMETERED === "1", r);
r = await run(repo("b-bad", B([{ name: "x", repo: "acme/api", period: "year", max_usd: 1 }]), API));
leg("malformed budget block: start denied with the reason, no request", r.code === 3 && /budgets\[0\]\.period must be one of: day, week, month/.test(r.err) && r.requests === 0, r);
r = await run(repo("b-noorigin", B([{ name: "acme-m", org: "acme", period: "month", max_runs: 99 }]), null));
leg("no git origin: the run's repository is unknown, denied (fail-closed)", r.code === 3 && /repository \(git origin\) is unknown/.test(r.err), r);
process.exit(0);
EOF
mkdir -p "$T/bud"
res="$(cd "$T/bud" && bun "$T/budget.ts" "$ROOT" "$T/bud" 2>&1)"
while IFS= read -r l; do
    case "$l" in PASS\ *) ok "budgets: ${l#PASS }" ;; FAIL\ *) bad "budgets: ${l#FAIL }" ;; esac
done <<< "$res"
case "$res" in *PASS*) ;; *) bad "budget driver printed no legs: $(head -3 <<< "$res" | tr '\n' ' ')" ;; esac
[ "$(grep -c '^PASS ' <<< "$res")" = 19 ] || bad "budget driver: expected 19 legs, got $(grep -c '^PASS ' <<< "$res") passes"

# review A2 item 3: .loki is gitignored, so a linked worktree has no policies file of its own; the main checkout's policy governs it
M="$(mrepo wtmain '{"actions":{"merge":"deny","deploy":"deny","pr":"deny"}}')"
git -C "$M" -c user.email=t@e -c user.name=t commit -q --allow-empty -m base && printf '*\n' > "$M/.loki/.gitignore"
WT="$T/merge/wt-linked"; git -C "$M" worktree add -q -b wt-linked "$WT" 2>/dev/null; mkdir -p "$WT/sub/deeper"
[ ! -e "$WT/.loki/policies.json" ] && ok "item 3 setup: the linked worktree has no policies file of its own" || bad "item 3 setup: $WT/.loki/policies.json exists"
for where in "$WT" "$WT/sub/deeper"; do
    lab="${where#"$T/merge/"}"
    MOUT="$(cd "$where" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
    [ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && has "item 3: loki merge pr from $lab is refused by the main checkout's actions.merge deny" "$MOUT" "gate: policy (denied by actions.merge" || bad "item 3 merge from $lab: rc $MRC '$MOUT'"
    o="$(cd "$where" && SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy check merge 2>&1)"; rc=$?
    [ "$rc" = 1 ] && has "item 3: loki policy check merge from $lab reads the main checkout's policy" "$o" "rule: actions.merge" || bad "item 3 policy check from $lab: rc $rc $o"
    o="$(cd "$where" && dep ts "$WT")" # deploy and the PR gate take the worktree top as their directory, as they do in a main checkout
    has "item 3: the deploy refusal run from $lab reads the main checkout's policy" "$o" "policy denied deploy: actions.deploy is deny"
    o="$(cd "$where" && bun "$T/gate.ts" "$ROOT" "$WT" run-wt 2>/dev/null)"
    has "item 3: the pull request gate from $lab is denied by the main checkout's actions.pr deny" "$o" '"deny":"PR not opened: policy denied (actions.pr is deny)"'
done
[ -s "$M/.loki/policy/events.jsonl" ] && [ ! -e "$WT/.loki/policy/events.jsonl" ] && ok "item 3: decisions made in the linked worktree are recorded in the main checkout" || bad "item 3: decision log location"
o="$(cd "$M" && node -e 'process.stdout.write(require(process.argv[1]).PolicyEngine.policyRoot(process.argv[2]))' "$ROOT/src/policies/engine.js" "$WT/sub" 2>&1)"
[ "$o" = "$(cd "$M" && pwd -P)/sub" ] && ok "item 3: engine policyRoot maps a linked worktree subdirectory to the same path in the main checkout" || bad "item 3 policyRoot: '$o'"
mkdir -p "$WT/sub/.git/objects"; : > "$WT/sub/.git/HEAD" # a .git folder git does not take for a repository: the answer stays git's
o="$(cd "$M" && node -e 'process.stdout.write(require(process.argv[1]).PolicyEngine.policyRoot(process.argv[2]))' "$ROOT/src/policies/engine.js" "$WT/sub" 2>&1)"
[ "$o" = "$(cd "$M" && pwd -P)/sub" ] && ok "item 3: a part-made .git folder inside a linked worktree does not move the policy root" || bad "item 3 part-made .git: '$o'"
rm -rf -- "${WT:?}/sub/.git"
o="$(cd "$WT" && PATH="$T/oldgit:$PATH" bash -c '. "$1"; _policy_root "$2"' _ "$T/root-fn.sh" "$WT/sub" 2>&1)"
[ "$o" = "$(cd "$M" && pwd -P)/sub" ] && ok "item 3: _policy_root on a git without --path-format (it echoes the flag) still finds the main checkout by hand" || bad "item 3 old git root: '$o'"
mkdir -p "$WT/.loki" && printf '%s' '{"actions":{"merge":"allow"}}' > "$WT/.loki/policies.json"
o="$(cd "$WT" && SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" policy check merge 2>&1)"; rc=$?
[ "$rc" = 1 ] && has "item 3: a policies file inside a linked worktree is refused, naming the main checkout, never read or skipped" "$OUT$o" "is in a linked git worktree" || bad "item 3 worktree own file: rc $rc $o"
MOUT="$(cd "$WT" && PATH="$GHB:$PATH" GH_HEAD="$HEADA" GH_LOG="$M/gh.log" LOKI_MERGE_POLL_S=0 SKILL_DIR="$ROOT" bash "$ROOT/autonomy/loki" merge pr 5 2>&1)"; MRC=$?
[ "$MRC" = 1 ] && [ "$(merges "$M")" = 0 ] && ok "item 3: ... and merge from that worktree is refused" || bad "item 3 worktree own file merge: rc $MRC '$MOUT'"
rm -f "$WT/.loki/policies.json"
SP="$T/merge/subproj"; mkdir -p "$SP/app/.loki"; git -C "$SP" init -q; printf '%s' '{"actions":{"deploy":"deny","merge":"deny"}}' > "$SP/app/.loki/policies.json"
chk "$SP/app" pre_deployment '{"action":"deploy"}'
[ "$RC" = 1 ] && has "item 3: a subproject's own policies file (main worktree, not linked) is still read as before" "$(dep ts "$SP/app")" "policy denied deploy: actions.deploy is deny" || bad "item 3 subproject: rc $RC $(field "$OUT" reason)"


# Service policy and single-use deploy approvals.
svc="$(mkfx service policies.json '{"actions":{"deploy":"require_approval"},"production":{"targets":[{"name":"web","environments":["preview"],"provider":"rehearsal","approvers":["Dana"],"change_windows":[{"start":"2000-01-01T00:00:00Z","end":"2099-01-01T00:00:00Z"}]}]}}')"
ctx='{"action":"deploy","target":"web","environment":"preview","subject":"service-build"}'
service_preflight() {
    OUT="$(cd "$svc" && node -e 'const {PolicyEngine}=require(process.argv[1]); process.stdout.write(JSON.stringify(new PolicyEngine(process.cwd()).preflightDeploy(JSON.parse(process.argv[2]))))' "$(dirname "$CHECK")/engine.js" "$ctx")"
}
service_preflight
sid="$(field "$OUT" record.id)"
(cd "$svc" && LOKI_PROJECT_DIR="$svc" node "$CHECK" --approve "$sid" --by Dana >/dev/null) || bad "approve service build"
service_preflight
[ "$(field "$OUT" allowed)" = true ] || bad "service preflight refused approval"
chk "$svc" pre_deployment "$ctx" LOKI_POLICY_RECORD=1
[ "$RC" = 0 ] || bad "service preflight consumed approval"
chk "$svc" pre_deployment "$ctx" LOKI_POLICY_RECORD=1
[ "$RC" = 2 ] || bad "service dispatch reused approval"
for extra in '"approvers":[]' '"change_windows":[]' '"change_windows":[{"start":"2025-02-30T00:00:00Z","end":"2099-01-01T00:00:00Z"}]' '"change_windows":[{"start":"2000-01-01T00:00:00Z","end":"2001-01-01T00:00:00Z"}]'; do
    printf '%s' "{\"production\":{\"targets\":[{\"name\":\"web\",\"provider\":\"rehearsal\",\"environments\":[\"preview\"],$extra}]}}" > "$svc/.loki/policies.json"
    chk "$svc" pre_deployment "$ctx"
    [ "$RC" = 1 ] || bad "service policy allowed $extra"
done

# ---- 8b. the allow list of deploy targets (#1013): production.targets decides which target may be deployed to, in which environment ----
# Planted defect: engine.js _unlistedTarget returns null at once: the four refusal legs fail.
PT='{"actions":{"deploy":"allow"},"production":{"targets":[{"name":"web","environments":["preview","production"],"provider":"rehearsal"}]}}'
AL="$(mkfx allowlist policies.json "$PT")"
tgt() { chk "$AL" pre_deployment "$1"; }
tgt '{"action":"deploy","subject":"c","target":"web","environment":"production"}'
[ "$RC" = 0 ] && [ "$(field "$OUT" decision)" = ALLOW ] && ok "allow list: a listed target in a listed environment is allowed" || bad "allow list: listed target rc $RC $(field "$OUT" reason)"
tgt '{"action":"deploy","subject":"c","target":"shop","environment":"production"}'
[ "$RC" = 1 ] && has "allow list: a target that is not listed is refused and the allowed ones are named" "$(field "$OUT" reason)" "target shop is not on the allow list in .loki/policies.json (allowed: web)" || bad "allow list: unlisted target rc $RC"
tgt '{"action":"deploy","subject":"c","target":"web","environment":"staging"}'
[ "$RC" = 1 ] && has "allow list: a listed target in another environment is refused" "$(field "$OUT" reason)" "target web is not allowed in staging" || bad "allow list: other environment rc $RC"
tgt '{"action":"deploy","subject":"c"}'
[ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = production.targets ] && has "allow list: a deploy that names no target is refused, actions.deploy allow or not" "$(field "$OUT" reason)" "names no target" || bad "allow list: no target rc $RC"
has "allow list: loki deploy --execute is refused by the same list, so it is no way around it" "$(dep ts "$AL")" "names no target"
tgt '{"action":"merge","subject":"c"}'
[ "$RC" = 0 ] && ok "allow list: it judges deploys only, a merge is decided as before" || bad "allow list: merge rc $RC"
badt=0
for t in '{"targets":{}}' '{"targets":[{"name":"web","environments":["live"],"provider":"rehearsal"}]}' '{"targets":[{"name":"web","environments":["preview"],"provider":"pipeline"}]}' '{"targets":[{"name":"web","environments":["preview"],"provider":"rehearsal","token":"x"}]}' '{"targets":[{"name":"web","environments":["preview"],"provider":"rehearsal","database":{"provider":"neon"}}]}' '{"approvers":[{"name":"Lee","classes":["everything"]}]}' '{"target":[]}'; do
    b="$(mkfx "allowbad$badt" policies.json "{\"actions\":{\"deploy\":\"allow\"},\"production\":$t}")"
    chk "$b" pre_deployment '{"action":"deploy","subject":"c","target":"web","environment":"preview"}'
    [ "$RC" = 1 ] && [ "$(field "$OUT" record.rule)" = policy-file ] || { bad "allow list: a block that cannot be read allowed a deploy: $t (rc $RC)"; badt=99; break; }
    badt=$((badt + 1))
done
[ "$badt" = 7 ] && ok "allow list: a production block with an unknown key, environment, provider setting or class denies everything (7 shapes)"

# ---- 9. dead modules gone ----
gone=0; for f in index approval cost; do [ -e "$ROOT/src/policies/$f.js" ] || gone=$((gone + 1)); done
refs="$(grep -rn -E "policies/(index|approval|cost)(\.js)?['\"]|require\(['\"]\./(approval|cost)['\"]\)|require\(['\"][./]*src/policies['\"]\)" "$ROOT/src" "$ROOT/autonomy" "$ROOT/loki-ts/src" "$ROOT/wiki" "$ROOT/docs" 2>/dev/null | head -3)"
[ "$gone" = 3 ] && [ -z "$refs" ] && ok "src/policies/index.js, approval.js and cost.js are deleted and nothing requires them" || bad "dead modules: gone $gone, refs: $refs"

# ---- 10. agents from the record (loki metrics --by model --agents) ----
# Plants: metrics.ts writing without --write, or over a file that lacks its first lines.
AG="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const fs = await import("node:fs"), { agentFiles, AGENT_HEAD } = await import("./src/measures/evidence.ts"), { resolveClaudeModel } = await import("./src/util/claude_model.ts");
const { runMetrics } = await import("./src/commands/metrics.ts");
const low = resolveClaudeModel("haiku"), id = resolveClaudeModel("sonnet");
const row = (model, kind, kept, usd) => ({ model, kind, settled: 10, kept, kept_text: `${kept} of 10`, cost_per_kept: `$${usd}`, cost_per_kept_usd: usd, enough: true });
const rows = [row(low, "docs", 10, 0.1), row(id, "docs", 9, 1), row(id, "code", 9, 1)];
const files = agentFiles(rows, []);
console.log("one=" + [files.length, files[0]?.name, files[0]?.model === low, files[0]?.text.includes(`\nmodel: ${low}\n`), files[0]?.text.includes("hand it back to the main conversation")].join(" "));
console.log("barred=" + agentFiles(rows, [low]).length);
const dir = `${process.env.T}/agents`, at = `${dir}/.claude/agents/loki-docs.md`;
fs.mkdirSync(dir, { recursive: true });
const { execFileSync } = await import("node:child_process"), git = (...a) => execFileSync("git", ["-C", dir, ...a], { stdio: "ignore" });
git("init", "-q");
let said = "";
const real = process.stdout.write.bind(process.stdout);
const env = { ...process.env, LOKI_CONTROL_URL: "http://127.0.0.1:1" };
const run = async (answer, ...args) => { said = ""; process.stdout.write = (s) => (said += s, true); await runMetrics(["--by", "model", "--agents", ...args], env, async () => Response.json({ rows: answer, note: "", say: "" }), dir); process.stdout.write = real; return said; };
const lone = await run(rows, "--write");
console.log("noorigin=" + [lone.includes("nothing to write"), fs.existsSync(`${dir}/.claude`)].join(" "));
git("remote", "add", "origin", "https://github.com/o/r.git");
await run(rows, "--write", "--repo", "o/other");
console.log("other=" + fs.existsSync(`${dir}/.claude`));
const none = await run([row(id, "code", 9, 1)], "--write");
console.log("none=" + [none.includes("nothing to write"), fs.existsSync(`${dir}/.claude`)].join(" "));
await run(rows);
console.log("print=" + fs.existsSync(`${dir}/.claude`));
await run(rows, "--write");
console.log("wrote=" + [fs.readdirSync(`${dir}/.claude/agents`).join(), fs.readFileSync(at, "utf8").startsWith(AGENT_HEAD)].join(" "));
fs.writeFileSync(at, "---\nname: loki-docs\n---\nmine\n");
const kept = await run(rows, "--write");
console.log("mine=" + [fs.readFileSync(at, "utf8").endsWith("mine\n"), kept.includes("left as it is")].join(" "));
fs.writeFileSync(`${dir}/loki.yaml`, `model_policy:\n  claude:\n    blind-writer: [${low}]\n`);
console.log("checker=" + (await run(rows)).includes("nothing to write"));
' 2>&1)"
has "agents: a choice for docs makes one agent with the chosen model and the hand-back sentence" "$AG" "one=1 loki-docs true true true"
has "agents: a barred model is never written" "$AG" "barred=0"
has "agents: no choice says nothing to write and writes nothing" "$AG" "none=true false"
has "agents: without --write nothing is written" "$AG" "print=false"
has "agents: --write writes the one file, marked as Loki's" "$AG" "wrote=loki-docs.md true"
has "agents: with no origin there is no record of this repository, so nothing is written" "$AG" "noorigin=true false"
has "agents: the record of another repository is never written into this checkout" "$AG" "other=false"
has "agents: a model loki.yaml names as a checker is never written" "$AG" "checker=true"
has "agents: a file Loki did not write is never replaced" "$AG" "mine=true true"

finish
