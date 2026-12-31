#!/usr/bin/env bash
# Label an issue, get a pull request: the reusable workflow .github/workflows/loki-issue-to-pr.yml, run without GitHub.
# New file: no existing tests/min test runs a workflow's own scripts; the engine half (one PR for a split issue, a
# rerun on a non-fast-forward, never closing a found PR) is in decompose-and-intake.sh.
# The workflow's own `run:` scripts are cut out of the YAML (no PyYAML: an indent-based reader) and run the way the
# runner runs them (bash --noprofile --norc -eo pipefail) with the literal `env:` values of their step, against a local
# bare mirror: the real bin/loki on the stub provider in the "agent job" clone, then the publish script in a second
# clone with a stub gh that keeps pull requests and issue comments as files. No network, no model. Asserts:
#   static:   the only trigger is workflow_call (this repository never runs it); no `${{ }}` inside a script; the agent
#             job asks for no write permission; the example calls the workflow with the three permissions and the secret;
#             the guide's copy-paste snippet names the same workflow and the repository setting. Pinning: the workflow,
#             the example and the guide name the release version (VERSION) and never @main; the version input defaults to it and every
#             npm install names an exact version. The workflow never sets LOKI_SPLIT_ONE_PR and holds no close, edit or
#             delete call for a pull request or branch.
#   small:    a VERIFIED run ends in ONE branch, ONE pull request and ONE comment carrying the label, the check counts,
#             the cost line, the receipt digest and the link. The patch is cut from the receipt's head_sha: the engine
#             leaves the checkout on the branch it started on, so HEAD holds no change.
#   rerun:    the same issue again opens a new pull request on a new branch; its body and the comment link the earlier
#             Loki pull requests of the issue (loki/issue-7-*, loki/7-combined*) for a person to close. No close, edit or
#             delete call is made, every earlier pull request and branch stays as it was, and a fork PR, another issue's PR
#             and a human branch are not named. The comment is edited in place (still one).
#   attempt:  GitHub "Re-run jobs" keeps the run id and raises the attempt: the rerun after a refused PR pushes a new
#             branch and opens the pull request. A push refused as a non-fast-forward, or for the token's permissions,
#             names that cause in the comment.
#   large:    an issue that runs as slices hands over no patch: no branch, no pull request, and the comment lists each
#             slice with its label and says no single pull request was opened.
#   no key:   no model key: nothing is installed or run, the comment names the secret and where to set it, exit 1.
#   setting:  GitHub refuses the PR ("not permitted to create"): the comment names the repository setting and gives the
#             compare link; a push refused for touching .github/workflows/ says so.
#   cost:     a metered stub run (E2E_STUB_USAGE) puts its dollars in the comment; an unmetered one says "not measured".
#   wording:  a split whose slices could not be combined, and a change that arrives with no verdict, are each reported
#             as that (never as "no change", never titled like a VERIFIED result).
#   data:     a hostile result.json (markup, a mention, shell text) puts none of its text in the comment.
#   status:   the publish job sets loki/receipt on the commit it pushed only when that commit's tree is the receipt's
#             "tree" and the receipt's verdict is the result's: success for VERIFIED, failure otherwise; a different
#             tree, a hostile tree value or a verdict mismatch makes no status call, and a refused call still opens
#             the pull request; the comment says which.
#   syntax:   the reusable workflow, the example, the composite action and the caller `loki github setup` writes parse as
#             YAML (Bun.YAML) with the four write permissions on the caller and statuses: write on the publish job.
#   setup:    `loki github setup` against a stub gh: --dry-run writes nothing and calls no gh; a real run writes the
#             pinned caller, creates the label, turns the Actions setting on keeping the default token permission, and
#             with no terminal leaves the secret as a remaining step; with a terminal gh prompts for the secret. A model
#             key in the environment never reaches the output, the gh calls or a file; an existing workflow is kept.
#   action:   the composite action .github/actions/issue-to-pr (the building block for a hand-written agent job) hands
#             over the same change in its patch output.
#
# Planted defects measured on 6a44b64b8 (each planted on the committed workflow, run, restored); the checks they failed
# then are named, and those checks are unchanged here unless noted:
#   1. collect: cut the patch from HEAD instead of $TIP; small fails.   2. run: `exit "$RC"` instead of `exit 0`.
#   4. publish: always `gh issue comment` (CID=""); rerun fails (a second comment).   5. publish: word() accepts any string; data fails.
#   6. key: always state=ok; both no key checks fail.   8. publish: `grep -qi 'not permitted to create'` -> 'never'; setting fails.
#   9. action.yml: TIP stays HEAD; action fails.   10. publish: the plain title for every result; no verdict fails.
#   12. publish: drop the plain dollar Cost line; cost fails.
#   13. (Stage A) docs/v10/GUIDE.md: drop the sentence "It has no triage router" (the guide cell fails).
# The workflow, example and guide of 6a44b64b8 itself (it closed earlier pull requests, named loki/issue-<n>-<run id>
# without the attempt, called @main, defaulted to npm latest and set LOKI_SPLIT_ONE_PR=local) fail the pinning,
# no-close, rerun, attempt and split checks below.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
need python3
cd "$ROOT" || exit 2

echo "TEST: label an issue, get one pull request and one comment (the reusable workflow's own scripts)"

WF="$ROOT/.github/workflows/loki-issue-to-pr.yml"
EX="$ROOT/docs/examples/loki-issue-to-pr.yml.example"
FIX="$ROOT/tests/min/fixtures/e2e"
export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
export LOKI_NO_COMPLETIONS=1
mkdir -p "$T/bin" "$T/tmp" "$T/steps"
export TMPDIR="$T/tmp"
env -u LOKI_ALLOW_AGENT_GITHUB_TOKEN true
unset LOKI_ALLOW_AGENT_GITHUB_TOKEN LOKI_MODEL_OVERRIDE LOKI_RECEIPT_SIGNING_KEY LOKI_SPEED LOKI_SPLIT_ONE_PR

# --- the workflow reader: one step's script and literal env, or every script -------------------------------------------
cat > "$T/wf.py" <<'PY'
import re, sys
def steps(path):
    """Yield (job, step id or name, env dict of literal values, script) for every step that has a `run: |` block.
    A composite action (`runs:` instead of `jobs:`) is one job named "runs" whose steps sit two columns further left."""
    L = open(path).read().split("\n"); job = None; in_jobs = False; i = 0; out = []; ind = 6
    while i < len(L):
        l = L[i]
        if re.match(r"^jobs:\s*$", l): in_jobs = True
        elif re.match(r"^runs:\s*$", l): job = "runs"; ind = 4
        elif in_jobs and re.match(r"^  [A-Za-z0-9_-]+:\s*$", l): job = l.strip()[:-1]
        elif job and l.startswith(" " * ind + "- "):
            j = i + 1
            while j < len(L) and not L[j].startswith(" " * ind + "- ") and not (in_jobs and re.match(r"^  [A-Za-z0-9_-]+:\s*$", L[j])): j += 1
            blk = L[i:j]; sid = None; name = None; env = {}; script = None; k = 0
            while k < len(blk):
                b = blk[k]
                m = re.match(r"^\s+(?:- )?(name|id): (.*)$", b)
                if m and m.group(1) == "id": sid = m.group(2).strip().strip("'\"")
                if m and m.group(1) == "name": name = m.group(2).strip().strip("'\"")
                if b.rstrip() == " " * (ind + 2) + "env:":
                    k += 1
                    while k < len(blk) and (blk[k].startswith(" " * (ind + 4)) or blk[k].strip() == ""):
                        e = re.match(r"^\s+([A-Z0-9_]+): '([^']*)'\s*(#.*)?$", blk[k])
                        if e: env[e.group(1)] = e.group(2)
                        k += 1
                    continue
                r = re.match(r"^(\s+)run: \|\s*$", b)
                if r:
                    cut = len(r.group(1)) + 2; body = []; k += 1
                    while k < len(blk) and (blk[k].strip() == "" or len(blk[k]) - len(blk[k].lstrip(" ")) >= cut):
                        body.append(blk[k][cut:] if blk[k].strip() else ""); k += 1
                    script = "\n".join(body).rstrip("\n") + "\n"
                    continue
                k += 1
            if script is not None: out.append((job, sid or name, env, script))
            i = j; continue
        i += 1
    return out
if __name__ == "__main__":
    path, mode = sys.argv[1], sys.argv[2]
    S = steps(path)
    if mode == "all":
        for job, sid, env, script in S: print("### %s/%s\n%s" % (job, sid, script))
    else:
        job, sid, outdir = sys.argv[3], sys.argv[4], sys.argv[5]
        hit = [s for s in S if s[0] == job and s[1] == sid]
        if len(hit) != 1: sys.stderr.write("want one %s/%s step with a script, found %d\n" % (job, sid, len(hit))); sys.exit(1)
        open("%s/%s.sh" % (outdir, sid), "w").write(hit[0][3])
        open("%s/%s.env" % (outdir, sid), "w").write("".join("%s=%s\n" % kv for kv in sorted(hit[0][2].items())))
PY
for s in key install run collect; do python3 -I "$T/wf.py" "$WF" step agent "$s" "$T/steps" || { bad "workflow has no agent step '$s'"; finish; exit 1; }; done
python3 -I "$T/wf.py" "$WF" step publish publish "$T/steps" || { bad "workflow has no publish step"; finish; exit 1; }
# The composite action's agent step (.github/actions/issue-to-pr): the building block for a hand-written agent job.
mkdir -p "$T/steps/action"
python3 -I "$T/wf.py" "$ROOT/.github/actions/issue-to-pr/action.yml" step runs run "$T/steps/action" && mv "$T/steps/action/run.sh" "$T/steps/action-run.sh" && mv "$T/steps/action/run.env" "$T/steps/action-run.env" \
    || { bad "the issue-to-pr action has no run step"; finish; exit 1; }

# step <id> <dir> VAR=value...: run that step's script like the Actions runner, with its literal env. Sets RC; output in $T/<id>.out.
step() {
    local id="$1" dir="$2"; shift 2
    local lit=() l
    while IFS= read -r l; do [ -n "$l" ] && lit+=("$l"); done < "$T/steps/$id.env"
    (cd "$dir" && env ${lit[@]+"${lit[@]}"} "$@" bash --noprofile --norc -eo pipefail "$T/steps/$id.sh") > "$T/$id.out" 2>&1
    RC=$?
}

# --- static -----------------------------------------------------------------------------------------------------------
trig="$(awk '/^on:/{on=1; next} on && /^[a-z]/{exit} on && /^  [a-z_]+:/{print $1}' "$WF" | tr '\n' ' ')"
[ "$trig" = "workflow_call: " ] && ok "static: the reusable workflow's only trigger is workflow_call (this repository never runs it)" || bad "static: triggers are: $trig"
ALL="$(python3 -I "$T/wf.py" "$WF" all)"
case "$ALL" in *'${{'*) bad "static: a run script holds a \${{ }} expression (values must arrive through env)" ;; *) ok "static: no \${{ }} expression inside any run script" ;; esac
agent_job="$(awk '/^  agent:/{on=1} /^  publish:/{on=0} on' "$WF")"
case "$agent_job" in *": write"*) bad "static: the agent job asks for a write permission" ;; *"contents: read"*"issues: read"*) ok "static: the agent job holds a read-only token (contents: read, issues: read)" ;; *) bad "static: the agent job permissions are not contents: read, issues: read" ;; esac
ex_job="$(awk '/^  loki:/{on=1; next} on && /^  [a-z-]+:/{exit} on' "$EX")"
case "$ex_job" in *"contents: write"*"pull-requests: write"*"issues: write"*"statuses: write"*"uses: asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@"*'ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}'*) ok "static: the example calls the reusable workflow with the four permissions (statuses: write included) and the model key" ;; *) bad "static: the example's loki job is not the documented caller" ;; esac
G="$ROOT/docs/v10/GUIDE.md"
grep -q '^    uses: asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@' "$G" && grep -q 'Allow GitHub Actions to create and approve pull requests' "$G" && grep -q 'GUIDE.md#triggers-without-a-cloud' "$ROOT/README.md" \
    && ok "static: the guide's copy-paste workflow calls the same workflow and names the repository setting; the README links to it" || bad "static: the guide lacks the workflow snippet or the repository setting, or the README does not link to it"
# Pinning: one release tag everywhere, an exact npm version, never main or latest.
# STAGE-A (not yet run): expected string derived by reading the code on 2026-11-22.
PIN_V="$(tr -d '[:space:]' < "$ROOT/VERSION")"; PIN="v$PIN_V"; PIN_RE="${PIN_V//./\\.}"
refs="$(grep -ho 'asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@[A-Za-z0-9._-]*' "$WF" "$EX" "$G" | sort | uniq -c | tr -s ' ')"
installs="$(grep -hoE 'npm install -g "?loki-mode[^ ]*' "$WF" "$EX")"
vdef="$(awk '/^      version:/{on=1} on && /default:/{print $2; exit}' "$WF")"
if [ "$(printf '%s\n' "$refs" | wc -l | tr -d ' ')" = 1 ] && grep -q "loki-issue-to-pr.yml@${PIN}$" <<< "$refs" && ! grep -n '@main' "$WF" "$EX" "$G" | grep -q 'loki-issue-to-pr' \
    && [ "$vdef" = "'${PIN_V}'" ] && ! grep -qvE "^npm install -g (\"loki-mode@\\\$\\{LOKI_VERSION\\}\"|loki-mode@${PIN_RE})\$" <<< "$installs" \
    && grep -q "version: '${PIN_V}'" "$EX" && grep -q "version: '${PIN_V}'" "$G"; then
    ok "static: the workflow, the example and the guide call @${PIN} only (never @main), the version input defaults to ${PIN_V} and every npm install names an exact version"
else bad "static: pinning wrong: refs [$refs] installs [$(printf '%s' "$installs" | tr '\n' ';')] default [$vdef]"; fi
grep -q '`loki start owner/repo --label <label>` is the command for many issues at once' "$G" && grep -q '`loki backlog`, described next, is the older form with a deterministic triage step; `loki start --label` runs every matching issue' "$G" && ok "guide: loki start --label is named as the many-issue command, and the guide says it runs every matching issue while loki backlog has the triage step" || bad "guide: loki start --label is not named as the many-issue command, or the guide no longer contrasts it with the loki backlog triage step"
# Never close, edit or delete: no such call anywhere in the workflow, and it never switches on a run-behaviour variable.
if grep -nE 'gh pr (close|edit|merge)|gh (api|issue)[^#]*-X *DELETE|push[^#]*(--delete| -d | :refs/)|branch -[dD] |LOKI_SPLIT_ONE_PR' "$WF"; then
    bad "static: the workflow holds a close, edit or delete call for a pull request or branch, or sets LOKI_SPLIT_ONE_PR"
else ok "static: the workflow holds no close, edit or delete call for a pull request or branch, and does not set LOKI_SPLIT_ONE_PR"; fi

# --- fixtures: the mirror, the stub gh, loki on the stub provider -----------------------------------------------------
mkdir -p "$T/src"
cp -R "$FIX/repo/." "$T/src/"
git -C "$T/src" init -q -b main
git -C "$T/src" config user.name e2e
git -C "$T/src" config user.email e2e@example.invalid
git -C "$T/src" add -A
git -C "$T/src" commit -q -m base
SHA="$(git -C "$T/src" rev-parse HEAD)"
EPIC_BODY="$(python3 -I - "$ROOT/tests/min/decompose-and-intake.sh" <<'PY'
import sys
src = open(sys.argv[1]).read().split("\n")
a = next(i for i, l in enumerate(src) if l.startswith("EPIC_BODY='"))
b = next(i for i in range(a + 1, len(src)) if src[i].endswith("'"))
print("\n".join([src[a][len("EPIC_BODY='"):]] + src[a + 1:b] + [src[b][:-1]]))
PY
)"
# The stub gh. State under $GH_STATE: issue.json, prs.tsv (number, head, cross, state), comments/<id>.md (+ .by), calls.log.
cat > "$T/bin/gh" <<'GH'
#!/usr/bin/env python3
import json, os, re, sys
S = os.environ["GH_STATE"]; a = sys.argv[1:]
open(S + "/calls.log", "a").write(" ".join(a) + "\n")
def opt(name):
    return a[a.index(name) + 1] if name in a else ""
def prs():
    try: return [l.rstrip("\n").split("\t") for l in open(S + "/prs.tsv") if l.strip()]
    except FileNotFoundError: return []
def save(rows): open(S + "/prs.tsv", "w").write("".join("\t".join(r) + "\n" for r in rows))
def comments():
    d = S + "/comments"; os.makedirs(d, exist_ok=True)
    return sorted(int(f[:-3]) for f in os.listdir(d) if f.endswith(".md"))
if a[:1] == ["auth"]: sys.exit(0)
if a[:2] == ["issue", "view"]:
    print('{"state": "OPEN", "closedByPullRequestsReferences": [], "comments": []}' if "comments" in " ".join(a) else open(S + "/issue.json").read()); sys.exit(0)
if a[:2] == ["pr", "create"]:
    mode = os.environ.get("GH_STUB_PR_FAIL", "")
    if mode == "setting": sys.stderr.write("pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)\n"); sys.exit(1)
    rows = prs(); n = 100 + len(rows) + 1
    rows.append([str(n), opt("--head"), "false", "open"]); save(rows)
    open(S + "/pr-%d.title" % n, "w").write(opt("--title")); open(S + "/pr-%d.body" % n, "w").write(open(opt("--body-file")).read())
    print("https://github.com/acme/calc/pull/%d" % n); sys.exit(0)
if a[:2] == ["pr", "list"]:
    # every open PR, as GitHub returns them; the caller filters (a --jq filter here would not be modelled)
    if opt("--state") != "open" or opt("--json") != "number,headRefName,isCrossRepository" or "--jq" in a: sys.stderr.write("stub gh: unexpected pr list query\n"); sys.exit(1)
    print(json.dumps([{"number": int(n), "headRefName": head, "isCrossRepository": cross == "true"} for n, head, cross, state in prs() if state == "open"])); sys.exit(0)
if a[:2] in (["pr", "close"], ["pr", "edit"], ["pr", "merge"]):
    rows = prs()
    for r in rows:
        if r[0] == a[2]: r[3] = a[1] + ":" + opt("--comment")
    save(rows); sys.exit(0)
if a[:1] == ["api"] and "-X" not in a and re.fullmatch(r"repos/acme/calc/issues/7/comments", a[1]):
    for c in comments():
        if open(S + "/comments/%d.by" % c).read() == "github-actions[bot]" and open(S + "/comments/%d.md" % c).read().startswith("<!-- loki-status -->"): print(c)
    sys.exit(0)
if a[:3] == ["api", "-X", "PATCH"]:
    m = re.fullmatch(r"repos/acme/calc/issues/comments/(\d+)", a[3]); f = opt("-F")
    if not m or not f.startswith("body=@"): sys.exit(1)
    open(S + "/comments/%s.md" % m.group(1), "w").write(open(f[len("body=@"):]).read()); sys.exit(0)
if a[:2] == ["issue", "comment"]:
    c = (comments() or [900])[-1] + 1
    open(S + "/comments/%d.md" % c, "w").write(open(opt("--body-file")).read()); open(S + "/comments/%d.by" % c, "w").write("github-actions[bot]"); sys.exit(0)
m = re.fullmatch(r"repos/acme/calc/statuses/([0-9a-f]{40})", a[1]) if a[:1] == ["api"] and len(a) > 1 else None
if m:
    if os.environ.get("GH_STUB_STATUS_FAIL"): sys.stderr.write("HTTP 403: Resource not accessible by integration\n"); sys.exit(1)
    f = [a[i + 1] for i in range(len(a) - 1) if a[i] == "-f"]
    open(S + "/statuses.log", "a").write("%s\t%s\n" % (m.group(1), "\t".join(f))); sys.exit(0)
if a[:2] == ["label", "create"]:
    if os.environ.get("GH_STUB_LABEL_EXISTS"): sys.stderr.write("label with name \"%s\" already exists; use `--force` to update its color and description\n" % a[2]); sys.exit(1)
    sys.exit(0)
if a[:2] == ["secret", "list"]:
    print("\n".join(x for x in os.environ.get("GH_STUB_SECRETS", "").split(",") if x)); sys.exit(0)
if a[:2] == ["secret", "set"]:
    open(S + "/secret-set.log", "a").write("tty=%s\n" % os.isatty(0)); sys.exit(0)
if a[:2] == ["api", "repos/acme/calc/actions/permissions/workflow"]:
    print(json.dumps({"default_workflow_permissions": "read", "can_approve_pull_request_reviews": os.environ.get("GH_STUB_CAN_APPROVE") == "true"})); sys.exit(0)
if a[:4] == ["api", "-X", "PUT", "repos/acme/calc/actions/permissions/workflow"]:
    sys.exit(0)
sys.stderr.write("stub gh: unsupported: %s\n" % " ".join(a)); sys.exit(1)
GH
cat > "$T/bin/loki" <<LK
#!/usr/bin/env bash
exec env LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" LOKI_RECEIPT_SIGNING_KEY_FILE="$T/k.pem" bash "$ROOT/bin/loki" "\$@"
LK
printf '#!/usr/bin/env bash\necho "npm $*" >> "%s/npm.log"\n' "$T" > "$T/bin/npm"
chmod +x "$T/bin/gh" "$T/bin/loki" "$T/bin/npm"
export PATH="$T/bin:$FIX/bin:$PATH"

# world <name> <issue title> <issue body>: a bare mirror, the agent job's clone and fresh gh state. Sets W, GH_STATE.
world() {
    W="$T/$1"; mkdir -p "$W/gh/comments" "$W/runner-a" "$W/runner-b"
    git clone -q --bare "$T/src" "$W/origin.git"
    git clone -q "$W/origin.git" "$W/agent"
    export GH_STATE="$W/gh"
    TITLE="$2" BODY="$3" python3 -I -c 'import json,os; json.dump({"number": 7, "title": os.environ["TITLE"], "body": os.environ["BODY"], "labels": [{"name": "loki"}], "author": {"login": "owner"}, "createdAt": "2026-10-29T00:00:00Z", "url": "https://github.com/acme/calc/issues/7"}, open(os.environ["GH_STATE"] + "/issue.json", "w"))'
}
# agent_job: the key, run and collect steps in the agent clone (a read-only token: the stub gh serves reads only there by use).
agent_job() {
    # RW-02 TITLE STAND-IN: issue #7 is prose, so its title now stands in as the one acceptance line and the seal asks the acceptance check about it; the stub
    # answers MET from this file (without it the stub's check call fails and every run here reads NOT PROVEN "acceptance not reviewed").
    printf 'MET 1: the diff makes the change the issue asks for\n' > "$T/rw02-met.txt"
    step key "$W/agent" ANTHROPIC_API_KEY=stub GITHUB_OUTPUT="$W/key.out"; KEY_STATE="$(sed -n 's/^state=//p' "$W/key.out")"
    step run "$W/agent" ANTHROPIC_API_KEY=stub GH_TOKEN=canary-read ISSUE=7 GITHUB_REPOSITORY=acme/calc GITHUB_ACTOR=tester RUNNER_TEMP="$W/runner-a" E2E_STUB_LINECHECK_FILE="$T/rw02-met.txt" "$@"; RUN_RC=$RC
    cp "$T/run.out" "$W/run.out"
    mkdir -p "$W/runner-a/loki-proof"; echo planted > "$W/runner-a/loki-proof/planted.txt" # a file an agent session could leave there
    step collect "$W/agent" ISSUE=7 GITHUB_SHA="$SHA" RUNNER_TEMP="$W/runner-a" GITHUB_SERVER_URL=https://github.com GITHUB_REPOSITORY=acme/calc GITHUB_RUN_ID=555; COLLECT_RC=$RC
    cp "$T/collect.out" "$W/collect.out"
}
# publish_job <run id> VAR=value...: a second runner: a fresh clone at the starting commit, the artifact, the publish step.
publish_job() {
    local id="$1"; shift
    rm -rf "$W/publish" "$W/runner-b"; mkdir -p "$W/runner-b"
    git clone -q "$W/origin.git" "$W/publish"
    if [ -d "$W/runner-a/loki-out" ]; then cp -R "$W/runner-a/loki-out" "$W/runner-b/loki-out"; fi
    step publish "$W/publish" GH_TOKEN=canary-write ISSUE=7 BASE=main REPO=acme/calc LABEL=loki PREFLIGHT="${KEY_STATE:-}" RUN_URL=https://github.com/acme/calc/actions/runs/"$id" \
        GITHUB_RUN_ID="$id" GITHUB_RUN_ATTEMPT=1 GITHUB_SERVER_URL=https://github.com RUNNER_TEMP="$W/runner-b" "$@"
    PUB_RC=$RC; cp "$T/publish.out" "$W/publish-$id.out"
}
branches() { git --git-dir="$W/origin.git" for-each-ref --format='%(refname:short)' refs/heads | tr '\n' ' '; }
ncomments() { ls "$GH_STATE/comments" 2>/dev/null | grep -c '\.md$'; }
comment() { cat "$GH_STATE"/comments/*.md 2>/dev/null; }
nopen() { awk -F'\t' '$4 == "open"' "$GH_STATE/prs.tsv" 2>/dev/null | grep -c "$1"; }
dump() { sed 's/^/    | /' "$1" | tail -15; }

# --- small: a VERIFIED run ends in one branch, one pull request, one comment ------------------------------------------
world small "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
agent_job
[ "$KEY_STATE" = ok ] && [ "$RUN_RC" = 0 ] && [ "$COLLECT_RC" = 0 ] && [ "$(cat "$W/runner-a/loki-out/rc" 2>/dev/null)" = 0 ] \
    && ok "small: the agent job's key, run and collect steps exit 0 (loki exit 0)" || { bad "small: agent job steps: key=$KEY_STATE run=$RUN_RC collect=$COLLECT_RC"; dump "$W/run.out"; dump "$W/collect.out"; }
[ "$(git -C "$W/agent" rev-parse --abbrev-ref HEAD)" = main ] && [ "$(git -C "$W/agent" rev-parse HEAD)" = "$SHA" ] && grep -q '^+export function multiply' "$W/runner-a/loki-out/loki.patch" 2>/dev/null \
    && ok "small: the checkout is still on main at the starting commit, and the patch (cut from the receipt's head_sha) holds the change" || bad "small: patch is $(wc -c < "$W/runner-a/loki-out/loki.patch" 2>/dev/null | tr -d ' ') bytes, HEAD $(git -C "$W/agent" rev-parse --abbrev-ref HEAD)"
head -n 1 "$W/runner-a/loki-out/pr-body.md" 2>/dev/null | grep -qx 'Resolves #7\.' && grep -Eq '^Receipt digest \(sha256\): [0-9a-f]{64}$' "$W/runner-a/loki-out/pr-body.md" \
    && ok "small: the PR body resolves the issue (VERIFIED) and carries the receipt digest" || bad "small: PR body wrong: $(head -n 1 "$W/runner-a/loki-out/pr-body.md" 2>/dev/null)"
[ -f "$W/runner-a/loki-proof/loki-proof.md" ] && [ ! -e "$W/runner-a/loki-proof/planted.txt" ] && grep -q '^Files in the loki-proof artifact of \[this workflow run\](https://github.com/acme/calc/actions/runs/555): the readable proof page' "$W/runner-a/loki-out/pr-body.md" \
    && ok "small: the proof page is written for the loki-proof artifact, without a file left there before, and the PR body links the run" || { bad "small: proof files wrong: $(ls -A "$W/runner-a/loki-proof" 2>/dev/null | tr '\n' ' ')"; grep -i 'proof' "$W/runner-a/loki-out/pr-body.md" | sed 's/^/    | /'; }
publish_job 555
[ "$PUB_RC" = 0 ] && [ "$(branches)" = "loki/issue-7-555-1 main " ] && [ "$(grep -c '^pr create ' "$GH_STATE/calls.log")" = 1 ] && [ "$(nopen .)" = 1 ] \
    && git --git-dir="$W/origin.git" show loki/issue-7-555-1:calc.ts | grep -q 'export function multiply' && [ "$(git --git-dir="$W/origin.git" rev-list --count main..loki/issue-7-555-1)" = 1 ] \
    && ok "small: the publish job pushes ONE branch (one commit on the starting commit) and opens ONE pull request" || { bad "small: publish exit $PUB_RC, branches: $(branches)"; dump "$W/publish-555.out"; }
C="$(comment)"
printf '%s\n' "$C" | sed 's/^/    small comment: /'
[ "$(ncomments)" = 1 ] && [ "$(head -n 1 <<< "$C")" = '<!-- loki-status -->' ] && grep -qx '### Loki: VERIFIED' <<< "$C" && grep -qx 'Pull request: https://github.com/acme/calc/pull/101' <<< "$C" \
    && grep -Eq '^Proof: [1-9][0-9]* of [1-9][0-9]* checks passed outside the model; [0-9]+ not proven \(listed in the pull request\)\.$' <<< "$C" \
    && grep -Fqx 'Cost: at least $0.008 (some sessions reported no cost).' <<< "$C" && grep -Eq '^Receipt: sha256 [0-9a-f]{16} ' <<< "$C" && grep -qx 'Run log: https://github.com/acme/calc/actions/runs/555' <<< "$C" \
    && ok "small: ONE comment on the issue carries the label, the check counts, the cost line, the receipt digest and the link" || { bad "small: comment wrong ($(ncomments) comments)"; printf '%s\n' "$C" | sed 's/^/    | /'; }
[ "$(cat "$GH_STATE/pr-101.title")" = "Loki: resolve #7" ] && ok "small: a VERIFIED pull request is titled plainly" || bad "small: title is $(cat "$GH_STATE/pr-101.title" 2>/dev/null)"
# The receipt's tree is the tree of the commit the publish job pushed, so that commit gets loki/receipt (success for VERIFIED).
RT="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("tree",""))' "$W/runner-a/loki-out/receipt.json" 2>/dev/null)"
RD="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("receipt_sha256","")[:12])' "$W/runner-a/loki-out/receipt.json" 2>/dev/null)"
PH="$(git --git-dir="$W/origin.git" rev-parse loki/issue-7-555-1 2>/dev/null)"
[ -n "$RT" ] && [ "$(git --git-dir="$W/origin.git" rev-parse 'loki/issue-7-555-1^{tree}')" = "$RT" ] \
    && [ "$(cat "$GH_STATE/statuses.log" 2>/dev/null)" = "$(printf '%s\tstate=success\tcontext=loki/receipt\tdescription=Loki run VERIFIED, receipt sha256:%s' "$PH" "$RD")" ] \
    && comment | grep -qx 'Commit status: loki/receipt is success on the pushed commit (its tree is the tree the receipt measured).' \
    && ok "status: the pushed commit's tree is the receipt's tree, so ONE loki/receipt success status is set on that commit and the comment says so" \
    || { bad "status: receipt tree '$RT', pushed tree $(git --git-dir="$W/origin.git" rev-parse 'loki/issue-7-555-1^{tree}' 2>/dev/null)"; sed 's/^/    status: /' "$GH_STATE/statuses.log" 2>/dev/null; }

cp -R "$W/runner-a/loki-out" "$W/loki-out.keep"

# --- action: the composite action's agent step hands over the same change (task text, no token in the step) -----------
git clone -q "$W/origin.git" "$W/action"
mkdir -p "$W/runner-c"
printf '# PRD: add a multiply(a, b) function to calc.ts\n\ncalc.ts needs multiply(a, b).\n' > "$W/prd.md"
# No inherited LOKI_ISOLATION (lib.sh exports "none"): the step itself must keep the run in this checkout.
_iso="${LOKI_ISOLATION-none}"; unset LOKI_ISOLATION
step action-run "$W/action" ISSUE_REF=acme/calc#7 PRD_FILE="$W/prd.md" GITHUB_ACTOR=tester RUNNER_TEMP="$W/runner-c" GITHUB_OUTPUT="$W/action.out"
export LOKI_ISOLATION="$_iso"
[ "$RC" = 0 ] && grep -q '^+export function multiply' "$W/runner-c/loki-out/loki.patch" 2>/dev/null && grep -q "^patch=$W/runner-c/loki-out/loki.patch$" "$W/action.out" && grep -q "^receipt=" "$W/action.out" \
    && ok "action: the issue-to-pr action's patch output holds the change (cut from the receipt's head_sha, not HEAD)" || { bad "action: exit $RC, patch $(wc -c < "$W/runner-c/loki-out/loki.patch" 2>/dev/null | tr -d ' ') bytes"; dump "$T/action-run.out"; }

# --- record: a NOT PROVEN run (loki exit 6) still hands over its events and receipt, and a job with no agent reads that one run ---
python3 -I "$T/wf.py" "$WF" step agent record "$T/steps" && python3 -I "$T/wf.py" "$WF" step read read "$T/steps" || { bad "record: the workflow has no agent record step or read job"; finish; exit 1; }
agent_only="$(awk '/^  agent:/{on=1} /^  publish:/{on=0} on' "$WF")"
read_job="$(awk '/^  read:/{on=1} on' "$WF")"
! grep -qE 'LOKI_(HUB|CONTROL)_(TOKEN|URL)|HUB_TOKEN' <<< "$agent_only" && grep -q '^    permissions: {}' <<< "$read_job" && ! grep -qE 'secrets\.|github\.token' <<< "$read_job" \
    && grep -q "if: always() && steps.record.outputs.run_id != ''" <<< "$agent_only" && grep -q '^    continue-on-error: true' <<< "$read_job" \
    && ok "record: the agent job holds no Hub token and uploads the record whatever happened; the read job holds no token and no secret" || bad "record: agent or read job is wrong"
SMALL_W="$W"; SMALL_GH="$GH_STATE"
world unproven "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
agent_job LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1 E2E_STUB_REVIEW=FLAG "E2E_STUB_REVIEW_EXTRA=UNMET: Acceptance: a planted line is not met"
step record "$W/agent" RUNNER_TEMP="$W/runner-a" GITHUB_OUTPUT="$W/record.out"; REC_RC=$RC
RID="$(sed -n 's/^run_id=//p' "$W/record.out" 2>/dev/null)"
[ "$(cat "$W/runner-a/loki-out/rc")" = 6 ] && [ "$REC_RC" = 0 ] && [ -s "$W/runner-a/loki-run/$RID/events.jsonl" ] && [ -s "$W/runner-a/loki-run/$RID/receipt.json" ] \
    && ok "record: a NOT PROVEN run (exit 6) hands over its events and receipt" || { bad "record: rc $(cat "$W/runner-a/loki-out/rc"), step $REC_RC, run '$RID'"; dump "$T/record.out"; }
read_run() { # <summary true|false> <record dir>
    rm -rf "$W/runner-r"; mkdir -p "$W/runner-r" "$W/home-r"; cp -R "$2" "$W/runner-r/loki-run"; : > "$W/summary.md"
    step read "$W" HOME="$W/home-r" RUN_ID="$RID" SHOW="$1" RUNNER_TEMP="$W/runner-r" GITHUB_STEP_SUMMARY="$W/summary.md"
}
read_run false "$W/runner-a/loki-run"
[ "$RC" = 0 ] && grep -q '"run_id"' "$W/runner-r/loki-why.json" 2>/dev/null && grep -q 'NOT PROVEN\|NOT_PROVEN' "$W/summary.md" && ! grep -qiE 'cost|hold' "$W/summary.md" \
    && ok "record: the read job reads the one named run; without the opt-in the summary has no cost and no hold kinds" || { bad "record: read exit $RC, summary: $(cat "$W/summary.md")"; dump "$T/read.out"; }
# The kinds come from the run's own sealed line; an edited log says nothing.
kinds="$(python3 -I - "$W/runner-a/loki-run/$RID/events.jsonl" <<'PY'
import json, sys
L = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
print(", ".join(sorted({h["kind"] for h in [e for e in L if e["type"] == "receipt.sealed"][-1]["data"]["held_by"]})))
PY
)"
read_run true "$W/runner-a/loki-run"
[ -n "$kinds" ] && grep -qx 'Cost: unknown.' "$W/summary.md" && grep -qx "Held by: $kinds." "$W/summary.md" \
    && ok "record: with the opt-in the summary shows the cost (unknown, never 0) and the hold kinds only" || bad "record: opt-in summary (kinds $kinds): $(cat "$W/summary.md")"
cp -R "$W/runner-a/loki-run" "$W/planted"
python3 -I - "$W/planted/$RID/events.jsonl" <<'PY'
import json, sys
L = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
for e in L:
    if e["type"] == "receipt.sealed": e["data"]["held_by"] = [{"kind": "planted_kind", "cause": "PRIVATE detail"}]
open(sys.argv[1], "w").write("".join(json.dumps(e) + "\n" for e in L))
PY
read_run true "$W/planted"
grep -qx 'Held by: unknown.' "$W/summary.md" && ! grep -q 'planted_kind\|PRIVATE' "$W/summary.md" \
    && ok "record: a log edited after the seal names no hold" || bad "record: an edited log is believed: $(cat "$W/summary.md")"
printf ' ' >> "$W/planted/$RID/receipt.json"; python3 -I -c 'import json,sys; p=sys.argv[1]; r=json.load(open(p)); r["receipt_sha256"]="0"*64; r["cost"]={"usd":9}; json.dump(r,open(p,"w"))' "$W/planted/$RID/receipt.json"
read_run true "$W/planted"
grep -qx 'Cost: unknown.' "$W/summary.md" && ok "record: a receipt that is not the sealed one gives no cost" || bad "record: swapped receipt summary: $(cat "$W/summary.md")"
grep -q "if: \${{ always() && steps.run.outputs.run_id != '' }}" "$ROOT/.github/actions/issue-to-pr/action.yml" && [ -s "$W/runner-a/loki-out/rc" ] \
    && ok "record: the composite action uploads the record also when its run step fails" || bad "record: the composite action has no always() upload"
git clone -q "$W/origin.git" "$W/action"; mkdir -p "$W/runner-c"
step action-run "$W/action" ISSUE_REF=acme/calc#7 PRD_FILE="$SMALL_W/prd.md" GITHUB_ACTOR=tester RUNNER_TEMP="$W/runner-c" GITHUB_OUTPUT="$W/action.out" LOKI_RISK_TIER=medium LOKI_REVIEW_DEFAULT=1 E2E_STUB_REVIEW=FLAG "E2E_STUB_REVIEW_EXTRA=UNMET: Acceptance: a planted line is not met"
AID="$(sed -n 's/^run_id=//p' "$W/action.out")"
[ "$RC" = 6 ] && [ -s "$W/runner-c/loki-run/$AID/events.jsonl" ] && ok "record: the action's run step exits 6 with the record already copied" || { bad "record: action exit $RC, run '$AID'"; dump "$T/action-run.out"; }
head -n 1 "$W/runner-c/loki-out/pr-body.md" 2>/dev/null | grep -q '^Refs acme/calc#7\. Loki result: ' && ! grep -q '^Resolves ' "$W/runner-c/loki-out/pr-body.md" \
    && ok "action: a result that is not VERIFIED only refers to the issue, so a merge does not close it" || bad "action: pr body of a NOT PROVEN run starts: $(head -n 1 "$W/runner-c/loki-out/pr-body.md" 2>/dev/null)"
W="$SMALL_W"; export GH_STATE="$SMALL_GH"

# --- rerun: a new pull request names the earlier ones for a person to close; nothing is closed, edited or deleted ------
# Planted: a fork PR with the same head name, another issue's PR, a human branch for this issue, and an earlier engine
# combined PR of this issue (loki/7-combined), all open; PR 101 (run 555) is the earlier run's own.
printf '%s\t%s\t%s\t%s\n' 90 loki/issue-7-111-1 true open 91 loki/issue-70-222-1 false open 92 loki/issue-7-manual false open 93 loki/7-combined false open >> "$GH_STATE/prs.tsv"
cp "$GH_STATE/prs.tsv" "$W/prs-before.tsv"
publish_job 556
NB="$(awk -F'\t' '$2 == "loki/issue-7-556-1" {print $1}' "$GH_STATE/prs.tsv")"
[ "$PUB_RC" = 0 ] && [ "$(branches)" = "loki/issue-7-555-1 loki/issue-7-556-1 main " ] && [ -n "$NB" ] && [ "$(grep -v "^$NB	" "$GH_STATE/prs.tsv")" = "$(cat "$W/prs-before.tsv")" ] \
    && ! grep -Eq '^(pr (close|edit|merge)|api -X DELETE)' "$GH_STATE/calls.log" \
    && ok "rerun: a new branch and pull request; every earlier pull request (the earlier run's, a human branch, a combined one) stays open and unchanged, and no close, edit or delete call is made" || { bad "rerun: PR state wrong (exit $PUB_RC)"; sed 's/^/    | /' "$GH_STATE/prs.tsv"; grep -E '^pr (close|edit|merge)' "$GH_STATE/calls.log" | sed 's/^/    call: /'; dump "$W/publish-556.out"; }
EB="$(sed -n '/^## Earlier pull requests$/,$p' "$GH_STATE/pr-$NB.body" 2>/dev/null)"
grep -q 'supersedes https://github.com/acme/calc/pull/101, https://github.com/acme/calc/pull/93, opened by an earlier Loki run' <<< "$EB" && grep -q 'please close them yourself' <<< "$EB" \
    && ! grep -Eq 'pull/(90|91|92)([^0-9]|$)' <<< "$EB" \
    && comment | grep -qx 'This pull request supersedes the earlier open Loki pull request(s) for this issue: https://github.com/acme/calc/pull/101 https://github.com/acme/calc/pull/93. Loki does not close or edit pull requests; please close them yourself.' \
    && ok "rerun: the new body and the comment link the earlier Loki pull requests of this issue (101, 93) and ask a person to close them; the fork PR, the other issue's PR and the human branch are not named" || { bad "rerun: earlier PRs not named right"; printf '%s\n' "$EB" | sed 's/^/    body: /'; comment | sed 's/^/    | /'; }
[ "$(ncomments)" = 1 ] && comment | grep -qx "Pull request: https://github.com/acme/calc/pull/$NB" && ! comment | grep -q '^Pull request: .*pull/101' \
    && ok "rerun: the issue still has ONE Loki comment, edited in place to the new pull request" || bad "rerun: $(ncomments) comments; $(comment | grep 'Pull request')"

# --- no_change: a finished run with nothing committed opens nothing and says so ---------------------------------------
: > "$W/runner-a/loki-out/loki.patch"
publish_job 557
[ "$PUB_RC" = 0 ] && [ "$(branches)" = "loki/issue-7-555-1 loki/issue-7-556-1 main " ] && comment | grep -qx '### Loki: VERIFIED, no pull request' \
    && ok "no change: an empty patch pushes nothing, opens nothing and the comment says there is nothing to open" || { bad "no change: exit $PUB_RC, $(comment | sed -n 2p)"; dump "$W/publish-557.out"; }

# --- split: the slices and their labels, and that no single pull request was opened; a change with no verdict --------
printf '%s' '{"split": true, "slices_total": 3, "slices": [["s1", "VERIFIED"], ["s2", "FAILED"], ["s3", "SKIPPED"]], "checks_total": 0, "checks_passed": 0, "not_proven": 0}' > "$W/runner-a/loki-out/result.json"
publish_job 559
[ "$PUB_RC" = 1 ] && comment | grep -qxF "The issue was large, so Loki ran it as 3 slices (s1 VERIFIED, s2 FAILED, s3 SKIPPED). This workflow does not combine slices into one change, so no single pull request was opened and the slices' changes were not published. The run log names each slice and its result." \
    && ! comment | grep -q 'without a committed change' \
    && ok "split: a split issue's comment lists each slice with its label and says no single pull request was opened" || { bad "split: worded wrong (exit $PUB_RC)"; comment | sed 's/^/    | /'; }
(cd "$W/agent" && git diff --binary "$SHA" "$(git for-each-ref --format='%(refname)' 'refs/heads/loki/e10-*' | head -n 1)" -- . ':(exclude).loki') > "$W/runner-a/loki-out/loki.patch"
printf '%s' '{"rc": 1}' > "$W/runner-a/loki-out/result.json"
publish_job 560
NV="$(awk -F'\t' '$2 == "loki/issue-7-560-1" {print $1}' "$GH_STATE/prs.tsv")"
[ "$PUB_RC" = 0 ] && [ -n "$NV" ] && [ "$(cat "$GH_STATE/pr-$NV.title")" = "Loki (no verdict): resolve #7" ] && comment | grep -qx '### Loki: no verdict' && comment | grep -q '^This result is not VERIFIED' \
    && ok "no verdict: a change that arrives without a verdict is titled and labelled as that, never like a VERIFIED one" || { bad "no verdict: exit $PUB_RC, title $(cat "$GH_STATE/pr-$NV.title" 2>/dev/null)"; comment | sed 's/^/    | /'; }

# --- attempt: GitHub "Re-run jobs" keeps the run id; the rerun still pushes a new branch ------------------------------
publish_job 561 GH_STUB_PR_FAIL=setting
publish_job 561 GITHUB_RUN_ATTEMPT=2
NA="$(awk -F'\t' '$2 == "loki/issue-7-561-2" {print $1}' "$GH_STATE/prs.tsv")"
[ "$PUB_RC" = 0 ] && [ -n "$NA" ] && git --git-dir="$W/origin.git" rev-parse -q --verify refs/heads/loki/issue-7-561-1 >/dev/null && comment | grep -qx "Pull request: https://github.com/acme/calc/pull/$NA" \
    && ok "attempt: after a refused pull request, Re-run jobs (same run id, attempt 2) pushes loki/issue-7-561-2 and opens the pull request" || { bad "attempt: exit $PUB_RC"; comment | sed 's/^/    | /'; dump "$W/publish-561.out"; }
# A push refused as a non-fast-forward (the branch already holds other commits) names that cause, not permissions.
OTHER="$(git --git-dir="$W/origin.git" -c user.name=t -c user.email=t@t.invalid commit-tree -p "$SHA" -m other "$SHA^{tree}")"
git --git-dir="$W/origin.git" update-ref refs/heads/loki/issue-7-562-1 "$OTHER"
publish_job 562
[ "$PUB_RC" = 1 ] && comment | grep -qF 'The run produced a change but publishing it failed (step: push_failed): the branch `loki/issue-7-562-1` already exists on GitHub with other commits (a non-fast-forward push is refused; Loki never forces a push).' \
    && ! comment | grep -q 'contents: write' && [ "$(git --git-dir="$W/origin.git" rev-parse refs/heads/loki/issue-7-562-1)" = "$OTHER" ] \
    && ok "attempt: a push refused as a non-fast-forward says so in the comment (not that permissions are missing) and the existing branch is untouched" || { bad "attempt: non-fast-forward cause wrong (exit $PUB_RC)"; comment | sed 's/^/    | /'; }

# --- status: loki/receipt only on a matching tree and verdict; never fatal --------------------------------------------
# The small run's artifact as it was handed over (the legs above changed the patch and the result).
rm -rf "$W/runner-a/loki-out"; cp -R "$W/loki-out.keep" "$W/runner-a/loki-out"
cp "$W/loki-out.keep/receipt.json" "$W/receipt.keep"; cp "$W/loki-out.keep/result.json" "$W/result.keep"
# rcpt <python expression on r> [result verdict]: rewrite the handed-over receipt (and the result's verdict when given).
rcpt() {
    python3 -I - "$W/receipt.keep" "$W/runner-a/loki-out/receipt.json" "$1" <<'PY'
import json, sys
r = json.load(open(sys.argv[1])); exec(sys.argv[3]); json.dump(r, open(sys.argv[2], "w"))
PY
    cp "$W/result.keep" "$W/runner-a/loki-out/result.json"
    if [ -n "${2:-}" ]; then python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); r["verdict"]=sys.argv[3]; json.dump(r, open(sys.argv[2], "w"))' "$W/result.keep" "$W/runner-a/loki-out/result.json" "$2"; fi
}
nstat() { wc -l < "$GH_STATE/statuses.log" 2>/dev/null | tr -d ' '; }
n0="$(nstat)"
rcpt 'r["tree"] = "'"$(git -C "$W/agent" rev-parse "$SHA^{tree}")"'"'
publish_job 580
[ "$PUB_RC" = 0 ] && [ "$(nstat)" = "$n0" ] && ! grep -q '^api repos/acme/calc/statuses/' <(tail -n 8 "$GH_STATE/calls.log") \
    && comment | grep -qx "Commit status: loki/receipt not set, because the pushed commit's tree differs from the tree the receipt measured." && comment | grep -q '^Pull request: ' \
    && ok "status: a receipt that measured another tree gets no status call; the pull request still opens and the comment says why" || { bad "status: tree mismatch (exit $PUB_RC, statuses $(nstat) was $n0)"; comment | sed 's/^/    | /'; }
rcpt 'r["verdict"] = "NOT_PROVEN"' NOT_PROVEN
publish_job 581
PH="$(git --git-dir="$W/origin.git" rev-parse loki/issue-7-581-1 2>/dev/null)"
[ "$PUB_RC" = 0 ] && [ "$(nstat)" = "$((n0 + 1))" ] && [ "$(tail -n 1 "$GH_STATE/statuses.log" | cut -f1,2,3)" = "$(printf '%s\tstate=failure\tcontext=loki/receipt' "$PH")" ] \
    && comment | grep -qx 'Commit status: loki/receipt is failure on the pushed commit (the result is not VERIFIED).' \
    && ok "status: a matching tree with a NOT PROVEN receipt sets loki/receipt failure on the pushed commit" || { bad "status: NOT_PROVEN (exit $PUB_RC)"; tail -n 1 "$GH_STATE/statuses.log" 2>/dev/null | sed 's/^/    status: /'; }
n1="$(nstat)"
rcpt 'r["verdict"] = "NOT_PROVEN"'
publish_job 582
[ "$PUB_RC" = 0 ] && [ "$(nstat)" = "$n1" ] && comment | grep -qx 'Commit status: loki/receipt not set, because the run handed over no receipt with a tree and the same verdict.' \
    && ok "status: a receipt whose verdict is not the result's (NOT_PROVEN against VERIFIED) gets no status call" || { bad "status: verdict mismatch (exit $PUB_RC)"; comment | sed 's/^/    | /'; }
rcpt 'r["tree"] = "$(touch pwned)"'
publish_job 583
[ "$PUB_RC" = 0 ] && [ "$(nstat)" = "$n1" ] && [ ! -e "$W/publish/pwned" ] && ! comment | grep -q 'touch' \
    && ok "status: a hostile tree value makes no status call and none of its text runs or reaches the comment" || { bad "status: hostile tree (exit $PUB_RC)"; comment | sed 's/^/    | /'; }
rcpt 'pass'
publish_job 584 GH_STUB_STATUS_FAIL=1
[ "$PUB_RC" = 0 ] && [ "$(nstat)" = "$n1" ] && comment | grep -qx 'Commit status: loki/receipt not set, because GitHub refused it (the calling job needs `statuses: write`).' && comment | grep -q '^Pull request: ' \
    && ok "status: a refused status call still opens the pull request and the comment names statuses: write" || { bad "status: refused (exit $PUB_RC)"; comment | sed 's/^/    | /'; }

# --- cost: a metered run prints its dollars ----------------------------------------------------------------------------
world cost "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
agent_job E2E_STUB_USAGE=2000
publish_job 570
echo "    cost: $(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r.get("cost_usd"), r.get("cost_partial"))' "$W/runner-a/loki-out/result.json" 2>&1) | $(comment | grep '^Cost')"
# The stub uses mixed prices in both runs. Never round a lower bound upwards.
[ "$PUB_RC" = 0 ] && comment | grep -Fqx 'Cost: at least $0.038 (some sessions reported no cost).' \
    && ok "cost: the comment preserves measured sessions even with an unmetered CLI session" || { bad "cost: comment cost line wrong (exit $PUB_RC)"; comment | sed 's/^/    | /'; dump "$W/run.out"; }
for row in '571 true 0' '572 false 0' '573 true 0.0199999' '574 false 1.25'; do
    read -r id partial amount <<< "$row"
    python3 -I -c 'import sys,json; p=sys.argv[1]; j=json.load(open(p)); j.update(cost_usd=float(sys.argv[2]),cost_partial=sys.argv[3]=="true"); json.dump(j, open(p, "w"))' "$W/runner-a/loki-out/result.json" "$amount" "$partial"
    publish_job "$id"
    case "$id" in
        571) wanted='Cost: not measured.' ;;
        572) wanted='Cost: $0.00.' ;;
        573) wanted='Cost: at least $0.019999 (some sessions reported no cost).' ;;
        574) wanted='Cost: $1.25.' ;;
    esac
    [ "$PUB_RC" = 0 ] && comment | grep -Fqx "$wanted" && ok "cost: $id $wanted" || bad "cost: $id $(comment | grep '^Cost:')"
done

# --- data: a hostile artifact puts none of its text on the issue -------------------------------------------------------
: > "$W/runner-a/loki-out/loki.patch"
printf '%s' '{"verdict": "<img src=x> @everyone VERIFIED", "cost_usd": "$(touch pwned)", "checks_passed": "9; rm -rf", "checks_total": -3, "not_proven": 1e99, "receipt_sha256": "`id`", "split": true, "slices_total": [1], "slices": [["<img src=x>", "VERIFIED"], ["s1", "@everyone"], ["s2; rm -rf", "NOT_PROVEN"]]}' > "$W/runner-a/loki-out/result.json"
publish_job 558
C="$(comment)"
case "$C" in *'<img'*|*'@everyone'*|*'touch'*|*'rm -rf'*|*'`id`'*) bad "data: text from the artifact reached the comment"; printf '%s\n' "$C" | sed 's/^/    | /' ;;
    *) grep -qx '### Loki: split into several slices, no pull request' <<< "$C" && [ ! -e "$W/publish/pwned" ] && [ "$PUB_RC" = 1 ] \
        && ok "data: a hostile result.json (slice ids and labels included) puts none of its text in the comment (exit 1)" || { bad "data: comment or exit wrong (exit $PUB_RC)"; printf '%s\n' "$C" | sed 's/^/    | /'; } ;;
esac

# --- no key: nothing runs, the comment names the secret ---------------------------------------------------------------
world nokey "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
step key "$W/agent" ANTHROPIC_API_KEY= GITHUB_OUTPUT="$W/key.out"; KEY_STATE="$(sed -n 's/^state=//p' "$W/key.out")"
[ "$RC" = 0 ] && [ "$KEY_STATE" = no_key ] && grep -q '^::error::ANTHROPIC_API_KEY is not set\. Add it under Settings > Secrets and variables > Actions' "$T/key.out" \
    && ok "no key: the key step reports no_key and names the secret and where to set it" || bad "no key: key step exit $RC, state '$KEY_STATE'"
publish_job 600
C="$(comment)"
[ "$PUB_RC" = 1 ] && [ "$(branches)" = "main " ] && ! grep -q '^pr create ' "$GH_STATE/calls.log" && [ "$(ncomments)" = 1 ] && grep -qx '### Loki: did not run' <<< "$C" \
    && grep -q 'The `ANTHROPIC_API_KEY` secret did not reach the workflow' <<< "$C" && grep -q 'Settings > Secrets and variables > Actions' <<< "$C" \
    && ok "no key: nothing is pushed or opened, the job fails, and ONE comment names the missing secret and where to add it" || { bad "no key: exit $PUB_RC, branches $(branches)"; printf '%s\n' "$C" | sed 's/^/    | /'; }
step install "$W/agent" LOKI_VERSION='latest; echo pwned'; r0=$RC
step install "$W/agent" LOKI_VERSION=latest; r1=$RC; step install "$W/agent" LOKI_VERSION=11.142; r2=$RC
[ "$r0" = 1 ] && [ "$r1" = 1 ] && [ "$r2" = 1 ] && [ ! -e "$T/npm.log" ] && ok "install: shell text, npm latest and a partial version are each refused before npm runs" || bad "install: bad version exits $r0 $r1 $r2"
step install "$W/agent" LOKI_VERSION=${PIN_V}
[ "$RC" = 0 ] && grep -qx "npm install -g loki-mode@${PIN_V}" "$T/npm.log" 2>/dev/null && ok "install: an exact version installs exactly that release" || bad "install: ${PIN_V} exit $RC, npm log $(cat "$T/npm.log" 2>/dev/null)"

# --- large: an issue that runs as slices hands over no patch and says so ----------------------------------------------
# The workflow never sets LOKI_SPLIT_ONE_PR, so under --no-pr the slices are not combined (the engine's run is the same
# as a plain `loki owner/repo#N --no-pr`): no branch, no pull request, and the comment lists the slices.
world large "Implement Advanced Search and Filtering with Full-Text Search Support" "$EPIC_BODY"
SPLIT='{"slices":[{"id":"s1","title":"search backend","acceptance":["slice_s1() returns \"s1\""],"depends_on":[],"files":["calc.ts"]},{"id":"s2","title":"search UI","acceptance":["slice_s2() returns \"s2\""],"depends_on":["s1"],"files":["calc.ts"]}]}'
agent_job E2E_STUB_MODE=slice E2E_STUB_PROVER=all E2E_STUB_SPLIT="$SPLIT" LOKI_ISSUE_WHOLE_FIRST=0  # this leg tests the split path; a large issue runs whole by default since 11.143.0
grep -E '^(#7 split|Outcome:|Combined:|Cost:)' "$W/run.out" | sed 's/^/    large: /'
P="$W/runner-a/loki-out"
echo "    large: loki rc $(cat "$P/rc" 2>/dev/null); result $(cat "$P/result.json" 2>/dev/null)"
[ "$RUN_RC" = 0 ] && [ "$COLLECT_RC" = 0 ] && grep -q '^#7 split into 2 slices' "$W/run.out" && ! grep -q '^Combined:' "$W/run.out" \
    && ok "large: the issue runs as 2 slices with no combine step, and the run and collect steps still succeed so the result is handed over" || { bad "large: run step exit $RUN_RC, collect $COLLECT_RC"; dump "$W/run.out"; }
[ -f "$P/loki.patch" ] && [ ! -s "$P/loki.patch" ] \
    && [ "$(python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); print(r["split"], r["slices_total"], ",".join(x[0] for x in r["slices"]))' "$P/result.json" 2>&1)" = "True 2 s1,s2" ] \
    && ok "large: no patch is handed over and the result names the split and its 2 slices" || { bad "large: patch $(wc -c < "$P/loki.patch" 2>/dev/null | tr -d ' ') bytes, result $(cat "$P/result.json" 2>/dev/null)"; dump "$W/collect.out"; }
publish_job 700
C="$(comment)"
printf '%s\n' "$C" | sed 's/^/    large comment: /'
# Each slice is VERIFIED: its acceptance line names slice_<id>() and what it returns, and the separate session's check (E2E_STUB_PROVER=all) fails without the change on that value.
WANT="$(printf '%s\n' '<!-- loki-status -->' '### Loki: split into 2 slices, no pull request' '' \
  "The issue was large, so Loki ran it as 2 slices (s1 VERIFIED, s2 VERIFIED). This workflow does not combine slices into one change, so no single pull request was opened and the slices' changes were not published. The run log names each slice and its result." \
  'Cost: not reported by this workflow for a split issue (the run log has the Cost line).' 'Run log: https://github.com/acme/calc/actions/runs/700' '' 'To run again, remove the `loki` label and add it back.')"
[ "$PUB_RC" = 1 ] && [ "$(branches)" = "main " ] && ! grep -q '^pr create ' "$GH_STATE/calls.log" && [ "$(ncomments)" = 1 ] \
    && [ "$C" = "$WANT" ] \
    && ok "large: no branch and no pull request; ONE comment lists both slices with their labels and says no single pull request was opened" || { bad "large: publish exit $PUB_RC, branches $(branches)"; printf '%s\n' "$C" | sed 's/^/    | /'; dump "$W/publish-700.out"; }

# --- setting: GitHub refuses the pull request, or the push ------------------------------------------------------------
world setting "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
agent_job
publish_job 701 GH_STUB_PR_FAIL=setting
C="$(comment)"
[ "$PUB_RC" = 1 ] && [ "$(ncomments)" = 1 ] && grep -q 'Allow GitHub Actions to create and approve pull requests' <<< "$C" \
    && grep -qx 'Until then, open it yourself: https://github.com/acme/calc/compare/main...loki/issue-7-701-1?expand=1' <<< "$C" && git --git-dir="$W/origin.git" rev-parse -q --verify refs/heads/loki/issue-7-701-1 >/dev/null \
    && ok "setting: when GitHub does not let the workflow open pull requests, the comment names the setting and links the pushed branch" || { bad "setting: exit $PUB_RC"; printf '%s\n' "$C" | sed 's/^/    | /'; }
printf '#!/bin/sh\necho "refusing to allow a GitHub App to create or update workflow .github/workflows/ci.yml without workflows permission" >&2\nexit 1\n' > "$W/origin.git/hooks/pre-receive"
chmod +x "$W/origin.git/hooks/pre-receive"
publish_job 702
[ "$PUB_RC" = 1 ] && comment | grep -q 'The change touches `.github/workflows/`, which the workflow token is not allowed to push' && ! git --git-dir="$W/origin.git" rev-parse -q --verify refs/heads/loki/issue-7-702-1 >/dev/null \
    && ok "setting: a push GitHub refuses for touching .github/workflows/ is reported as that on the issue" || { bad "setting: workflows push refusal: exit $PUB_RC"; comment | sed 's/^/    | /'; }
printf '#!/bin/sh\necho "remote: Permission to acme/calc.git denied to github-actions[bot]." >&2\nexit 1\n' > "$W/origin.git/hooks/pre-receive"
publish_job 703
[ "$PUB_RC" = 1 ] && comment | grep -qF 'publishing it failed (step: push_failed): GitHub refused the workflow token'"'"'s permissions' && ! comment | grep -q 'denied to' \
    && ok "setting: a push refused for the token's permissions names that cause, as a fixed phrase (none of git's text reaches the comment)" || { bad "setting: permission push refusal: exit $PUB_RC"; comment | sed 's/^/    | /'; }
rm -f "$W/origin.git/hooks/pre-receive"
# A patch that does not apply names that cause, even when its own paths hold words such as "permission".
printf 'diff --git a/permissions-denied.ts b/permissions-denied.ts\n--- a/permissions-denied.ts\n+++ b/permissions-denied.ts\n@@ -1 +1 @@\n-403 forbidden\n+x\n' > "$W/runner-a/loki-out/loki.patch"
publish_job 704
[ "$PUB_RC" = 1 ] && comment | grep -qF 'publishing it failed (step: apply_failed): the patch does not apply to the commit the run started from.' && ! comment | grep -q 'permissions-denied' \
    && ok "setting: a patch that does not apply names that cause, not one its file names suggest" || { bad "setting: apply cause wrong: exit $PUB_RC"; comment | sed 's/^/    | /'; }

# --- setup: loki github setup against the stub gh (dry run, no terminal, a terminal) ------------------------------------
SU="$T/setup"; mkdir -p "$SU/gh/comments" "$SU/repo"
git -C "$SU/repo" init -q -b main && git -C "$SU/repo" remote add origin https://github.com/acme/calc.git
export GH_STATE="$SU/gh"
CANARY="sk-ant-canary-$$-not-a-key"
# setup_run <out name> VAR=value...: loki github setup in the scratch checkout with a model key in the environment. Sets RC.
setup_run() {
    local o="$1"; shift
    (cd "$SU/repo" && env ANTHROPIC_API_KEY="$CANARY" "$@" bash "$ROOT/bin/loki" github setup) > "$SU/$o.out" 2>&1 < /dev/null
    RC=$?
}
WFC="$SU/repo/.github/workflows/loki-issue-to-pr.yml"
(cd "$SU/repo" && env ANTHROPIC_API_KEY="$CANARY" bash "$ROOT/bin/loki" github setup --dry-run) > "$SU/dry.out" 2>&1 < /dev/null; RC=$?
[ "$RC" = 0 ] && [ ! -e "$SU/repo/.github" ] && [ ! -s "$GH_STATE/calls.log" ] && [ "$(grep -cE '^  \[[1-4]/4\] ' "$SU/dry.out")" = 4 ] \
    && grep -q '^  \[2/4\] label: would run: gh label create loki --repo acme/calc ' "$SU/dry.out" && grep -q "uses: asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@${PIN}\$" "$SU/dry.out" \
    && ok "setup: --dry-run prints the four steps and the workflow it would write, writes nothing and calls no gh command" || { bad "setup: dry run (exit $RC, gh calls $(wc -l < "$GH_STATE/calls.log" 2>/dev/null))"; dump "$SU/dry.out"; }
setup_run real GH_STUB_CAN_APPROVE=false
[ "$RC" = 1 ] && [ -f "$WFC" ] && grep -qx "    uses: asklokesh/loki-mode/.github/workflows/loki-issue-to-pr.yml@${PIN}" "$WFC" && grep -qx "      version: '${PIN_V}'" "$WFC" \
    && grep -qx 'label create loki --repo acme/calc --color 5319e7 --description Loki Mode: open a pull request for this issue' "$GH_STATE/calls.log" \
    && grep -qx 'api -X PUT repos/acme/calc/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true' "$GH_STATE/calls.log" \
    && ! grep -q '^secret set' "$GH_STATE/calls.log" && grep -q 'secret: not set: there is no terminal for gh to ask on' "$SU/real.out" \
    && grep -q '^  1\. set the model key in a terminal: gh secret set ANTHROPIC_API_KEY --repo acme/calc$' "$SU/real.out" && grep -q "^  3\. label an issue 'loki'$" "$SU/real.out" \
    && ok "setup: a real run writes the pinned caller, creates the label, turns the Actions setting on keeping the default token permission, and with no terminal leaves the secret as a remaining step (exit 1)" \
    || { bad "setup: real run (exit $RC)"; dump "$SU/real.out"; sed 's/^/    call: /' "$GH_STATE/calls.log"; }
# A terminal (a pty): gh is asked to prompt for the secret itself; the label and the setting already exist.
cp "$WFC" "$SU/wf.first"
nput="$(grep -c 'actions/permissions/workflow -f' "$GH_STATE/calls.log")"
(cd "$SU/repo" && env ANTHROPIC_API_KEY="$CANARY" GH_STUB_LABEL_EXISTS=1 GH_STUB_CAN_APPROVE=true python3 -I -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' bash "$ROOT/bin/loki" github setup) > "$SU/tty.out" 2>&1 < /dev/null; RC=$?
tr -d '\r' < "$SU/tty.out" > "$SU/tty.txt"
[ "$RC" = 0 ] && [ "$(cat "$GH_STATE/secret-set.log" 2>/dev/null)" = "tty=True" ] && grep -qx 'secret set ANTHROPIC_API_KEY --repo acme/calc' "$GH_STATE/calls.log" \
    && grep -q "label: 'loki' already exists" "$SU/tty.txt" && grep -q 'setting: already on' "$SU/tty.txt" && grep -q 'is already present and current' "$SU/tty.txt" && cmp -s "$WFC" "$SU/wf.first" \
    && [ "$(grep -c 'actions/permissions/workflow -f' "$GH_STATE/calls.log")" = "$nput" ] \
    && ok "setup: with a terminal gh prompts for the secret on it; an existing label, an on setting and a current workflow are left as they are (exit 0)" || { bad "setup: terminal run (exit $RC)"; dump "$SU/tty.txt"; tail -n 6 "$GH_STATE/calls.log" | sed 's/^/    call: /'; }
printf 'name: mine\n' > "$WFC"
setup_run keep GH_STUB_SECRETS=ANTHROPIC_API_KEY GH_STUB_CAN_APPROVE=true
[ "$RC" = 0 ] && [ "$(cat "$WFC")" = "name: mine" ] && grep -q 'exists with other content; kept as it is' "$SU/keep.out" && grep -q 'ANTHROPIC_API_KEY is already set' "$SU/keep.out" \
    && ok "setup: an existing workflow file with other content is never overwritten, and an existing secret is not asked for again" || { bad "setup: keep (exit $RC)"; dump "$SU/keep.out"; }
if grep -rqF "$CANARY" "$SU"/*.out "$GH_STATE" "$SU/repo"; then bad "setup: the model key from the environment reached the output, a gh call or a file"
else ok "setup: a model key in the environment never reaches the output, any gh call or argument, or a file in the checkout"; fi
# A caller saved under another name (the guide's loki.yml) is kept and no second caller is written.
mv "$WFC" "$SU/wf.mine.keep"; sed 's/^name: .*/name: Loki/' "$SU/wf.first" > "$SU/repo/.github/workflows/loki.yml"
setup_run other GH_STUB_SECRETS=ANTHROPIC_API_KEY GH_STUB_CAN_APPROVE=true
[ "$RC" = 0 ] && [ ! -e "$WFC" ] && grep -q '^  \[1/4\] workflow: .github/workflows/loki.yml already calls the Loki workflow; nothing written' "$SU/other.out" \
    && grep -q 'git add .github/workflows/loki.yml ' "$SU/other.out" \
    && ok "setup: a caller already saved under another name is kept and no second caller is written (one label, one run)" || { bad "setup: other caller (exit $RC)"; dump "$SU/other.out"; }
rm -f "$SU/repo/.github/workflows/loki.yml"; mv "$SU/wf.mine.keep" "$WFC"
(cd "$SU/repo" && bash "$ROOT/bin/loki" github setup --label 'bad label;x') > "$SU/badlabel.out" 2>&1 < /dev/null; r1=$?
(cd "$T" && bash "$ROOT/bin/loki" github setup --dry-run) > "$SU/norepo.out" 2>&1 < /dev/null; r2=$?
[ "$r1" = 2 ] && [ "$r2" = 1 ] && ok "setup: a label with shell characters is refused (exit 2) and a run outside a checkout stops (exit 1)" || bad "setup: refusals exit $r1 $r2"

# --- syntax: every workflow file parses as YAML with the permissions the path needs ------------------------------------
cp "$WFC" "$SU/wf.mine"; cp "$SU/wf.first" "$WFC"
if YS="$(bun -e '
const [wf, ex, act, caller] = process.argv.slice(1).map((p) => Bun.YAML.parse(require("fs").readFileSync(p, "utf8")));
const four = (p) => ["contents", "pull-requests", "issues", "statuses"].every((k) => p?.[k] === "write");
const ok = [
  wf?.on?.workflow_call !== undefined, wf?.jobs?.publish?.permissions?.statuses === "write", wf?.jobs?.agent?.permissions?.statuses === undefined,
  four(ex?.jobs?.loki?.permissions), ex?.jobs?.loki?.uses === caller?.jobs?.loki?.uses, typeof act?.runs?.steps?.length === "number",
  four(caller?.jobs?.loki?.permissions), caller?.on?.issues?.types?.[0] === "labeled", caller?.jobs?.loki?.secrets?.ANTHROPIC_API_KEY === "${{ secrets.ANTHROPIC_API_KEY }}",
  caller?.jobs?.loki?.with?.version === ex?.jobs?.loki?.with?.version,
];
console.log(ok.join(","));' "$WF" "$EX" "$ROOT/.github/actions/issue-to-pr/action.yml" "$WFC" 2>&1)" && [ "$YS" = "true,true,true,true,true,true,true,true,true,true" ]; then
    ok "syntax: the reusable workflow, the example, the composite action and the caller setup writes parse as YAML; publish (not agent) holds statuses: write, and the caller and the example grant the four writes and call the same pinned workflow"
else bad "syntax: YAML check gave: $YS"; fi

# --- the example's /loki fix job: its own script hands over a patch that holds the change -------------------------------
world fix "add a multiply(a, b) function to calc.ts" "calc.ts needs multiply(a, b)."
FIXSTEP='Apply the request (model key, no GitHub token)'
mkdir -p "$W/runner-a/loki-cmd"; printf 'add a multiply(a, b) function to calc.ts\n' > "$W/runner-a/loki-cmd/fix-text.txt"
if python3 -I "$T/wf.py" "$EX" step pr-fix "$FIXSTEP" "$T/steps" && mv "$T/steps/$FIXSTEP.sh" "$T/steps/prfix.sh" && mv "$T/steps/$FIXSTEP.env" "$T/steps/prfix.env"; then
    step prfix "$W/agent" ANTHROPIC_API_KEY=stub GITHUB_ACTOR=tester RUNNER_TEMP="$W/runner-a" E2E_STUB_LINECHECK_FILE="$T/rw02-met.txt"
    [ "$RC" = 0 ] && grep -q '^+export function multiply' "$W/runner-a/loki-out/loki.patch" 2>/dev/null \
        && ok "example /loki fix: the patch handed to the publish job holds the change" || { bad "example /loki fix: exit $RC, patch is $(wc -c < "$W/runner-a/loki-out/loki.patch" 2>/dev/null | tr -d ' ') bytes"; dump "$T/prfix.out"; }
else bad "example /loki fix: no pr-fix agent step"; fi

# --- the review action: its directory input reaches the CLI as one argument ----------------------------------------------
mkdir -p "$T/steps/review" "$T/review-bin"
printf '#!/bin/sh\nprintf "[%%s]" "$@"\n' > "$T/review-bin/loki"; chmod +x "$T/review-bin/loki"
if python3 -I "$T/wf.py" "$ROOT/.github/actions/review/action.yml" step runs review "$T/steps/review"; then
    out="$(PATH="$T/review-bin:$PATH" REVIEW_DIRECTORY="services/my api" REVIEW_JSON=true bash --noprofile --norc -eo pipefail "$T/steps/review/review.sh" 2>&1)"
    [ "$out" = "[review][services/my api][--json]" ] && ok "review action: a directory with a space is one argument" || bad "review action: the CLI got: $out"
else bad "review action: no review step"; fi
vc_body=0; for f in "$WF" "$ROOT/.github/actions/issue-to-pr/action.yml"; do grep -q 'download the loki-run artifact of this run and run \\`loki verify ${RUN_DIR##\*/}/receipt.json' "$f" && vc_body=$((vc_body + 1)); done
[ "$vc_body" = 2 ] && ok "the pull request body names the artifact that holds the events beside the receipt, so loki verify has both" || bad "pull request body check line: $vc_body of 2"
! grep -q 'LOKI_MAX_ITERATIONS' "$ROOT/.github/actions/issue-to-pr/action.yml" && grep -q "Accepted for compatibility; has no effect. Use budget_limit" "$ROOT/.github/actions/issue-to-pr/action.yml" \
    && ok "action: max_iterations no longer claims to bound a run" || bad "action: max_iterations still reads as a ceiling"

finish
