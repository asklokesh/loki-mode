#!/usr/bin/env bash
# Supported providers are claude (Claude Code CLI, or an Anthropic API key on the
# bundled Agent SDK), opencode (any model, OpenRouter included), codex and
# gemini (in a container, through the Agent Client Protocol), and loki (Loki's own
# loop, any model behind an API, in a container). cline and aider were
# removed. Asserts:
#   removed:  each removed name exits 2 with the one migration line, through
#             --provider X, --provider=X, LOKI_PROVIDER=X, `loki provider show|info|models X`
#             and `loki estimate --provider X`; the bash and Bun messages are
#             byte-identical; an unknown name still gets the supported list.
#   saved:    a removed name saved in .loki/state/provider gets the same line plus how to clear it
#             (`loki provider set claude`) from `loki start`, `loki quick`, `--engine engine10`, `loki route`
#             and `loki provider [show]` (Bun and bash), exit 2; the hint is byte-identical on both sides; after
#             `loki provider set claude` the project shows claude, exit 0.
#   claude:   an engine10 run on the stub claude CLI ends VERIFIED.
#   opencode: an engine10 run with --provider opencode --model
#             openrouter/deepseek/deepseek-v3.2 and OPENROUTER_API_KEY reaches the
#             stub opencode as `run --auto -m openrouter/deepseek/deepseek-v3.2`
#             with the key in its environment, and the stub's change lands.
#   saved engine: `loki provider set opencode` is honored by the engine: `loki start` and a bare `loki "task"` with
#             opencode saved run every session on opencode; `start --dry-run` names the saved provider, and LOKI_PROVIDER
#             still wins over it; a bare `loki "task"` with a removed name saved gets the migration line and the hint
#             (exit 2); a CRLF-saved name reads as the name.
#   adapters: the agent contract (#894). No file outside the adapter files starts an agent or builds a model call's argv; on stub agents,
#             the Claude Code CLI, the Agent SDK and opencode give one event stream that ends with a cause, resume and stop through it, and the
#             files a turn changed come from git, never from what the agent says it changed.
#   codex, gemini: #943, #944. `--provider codex` and `--provider gemini` go through the Agent Client Protocol: refused without its key, every session in a container with that key only; pinned
#             by version and checksum (docker/agents); its result file says "limited" and names what is missing.
#   protocol: #941. The Agent Client Protocol client on a stub agent (fixtures/acp/agent.ts): version 1 only, text chunks put together into whole messages,
#             every permission request granted, no file taken from a file event, the history an agent sends again on a load left out, the turn's tokens from
#             the agent's own report as that agent counts, with the gap named, the repository's instruction files given to an agent that does not read them, no session outside a container; and the stub passes the conformance cases through the client.
#   loop:     #973. Loki's own loop: which server a model id goes to and with which key, the loop on an endpoint of its own (fixtures/loop/drive.ts) over
#             both wire formats, and one engine run in the container with no agent program, whose sessions hold a stand-in for the key.
#   editor:   #942. `loki acp` on the raw protocol, its label for every way a run ends, a cancel, and one run from a stand-in editor (fixtures/acp/editor.ts)
#             through the engine on the stub claude.
#   conform:  the conformance suite (#895, loki-ts/scripts/conformance.ts) on a stand-in model: every pinned agent version has a result file that
#             names every case, the pins are the versions the SDK carries and the sandbox image installs, a loop record nobody has run is a SKIP that names the
#             command, and a case the result file says passed
#             still passes here. An agent that is not on this machine is skipped with a line. canary (#896): the suite's canary cases plant fake
#             tokens in every home location of autonomy/lib/secret-paths.json, in .env and in the environment; an adapter that gives one away fails.
#   runner:   the time bound and the canary cases with what a runner's worker is started with, on the stub agent.
#   boundary: #897, #864. Every one of those opencode sessions ran in a container (the stand-in docker): a new empty HOME, only the model's own key among
#             the credentials, its own filtering proxy. The rest of the boundary is in run-safety.sh.
#   models:   #1052. Default model ids live in the catalog only; helpers follow its newest, label calls its pinned ones; no price but a model's own; no
#             request turns thinking off on a model that cannot; the record names the model that answered.
#   no key:   the same opencode run without OPENROUTER_API_KEY or an opencode
#             OpenRouter login is refused before any session, naming the key.
#   toolless: toolLessCall (sdk_invoker.ts), on a stub client and a stub Agent SDK query(): no tools on either route; thinking off is
#             {type:"disabled"}, low is adaptive at effort low; the subscription route sends tools [], maxTurns 1, no setting sources,
#             no session file, a fixed title and CLAUDE_CODE_MAX_OUTPUT_TOKENS=maxTokens; each call is one priced child-ledger line (run_id, thinking tokens); an unreadable
#             result is an unmeasured line; LOKI_E10_MAX_COST_USD bounds the query (maxBudgetUsd) and a reached cap sends nothing.
#   grep:     no removed provider name in shipped code paths, apart from the
#             migration lists/message and model-family price or key rows.
#
# Planted defects used to prove this test can fail (each reverted afterwards):
#   1. bin/loki: drop the removed-provider guard (the --provider cline leg reads
#      the engine's own refusal, not the migration line).
#   2. loki-ts/src/runner/types.ts: change one word of removedProviderMessage
#      (the byte-identical leg fails).
#   3. bin/loki: send openrouter/* to LOKI_MODEL_ROUTE even for opencode (the
#      stub sees no -m and the argv leg fails).
#   4. loki-ts/src/commands/doctor.ts: drop the openrouter credential check (the
#      no-key run starts a session).
#   5. add `case "cline":` back to loki-ts/src/runner/providers.ts (the grep leg fails).
#   6. autonomy/route.sh: drop the removed-provider check after _route_provider (the saved start legs read the
#      generic "is not supported" refusal).
#   7. loki-ts/src/commands/provider.ts: drop the saved removed-provider check in runProviderShow (saved show leg
#      prints "Provider: cline", exit 0).
#   8. providers/loader.sh: change one word of loki_removed_saved_provider_hint (the byte-identical hint leg fails).
#  10. loki-ts/src/engine10/supervisor.ts: drop the resolveRunProvider saved check (the saved-opencode runs go to claude,
#      and the bare saved-cline leg runs instead of refusing).
#  11. autonomy/route.sh _route_provider: drop the trailing-whitespace strip (the CRLF cline leg prints 'cline\r').
#  13. autonomy/loki cmd_provider_show: put ${saved_provider} before ${LOKI_PROVIDER} again (bashshow leg names opencode).
#  14. loki-ts/src/commands/provider.ts defaultProvider (show) or runProviderList: saved before env (bunshow, bunlist legs).
#  16. loki-ts/src/contrib/plan_cmd.ts: back to
#      `LOKI_PROVIDER || "claude"` (the plan leg's opencode log stays empty). 17. cost_preview.ts runEstimate: same
#      (the estimate-saved-cline leg runs instead of refusing). 18. autonomy/route.sh: drop the saved hint on the
#      unsupported-provider message (the bogus saved leg).
#  19. sdk_invoker.ts toolLessThinking: off no longer disabled; drop `tools: []`; drop the ledger append on the SDK route; drop the cap
#      refusal; drop maxBudgetUsd; drop the fixed title; drop the max-output env; meter a cap without a run id (each fails the toolless leg).
#  20. sdk_invoker.ts classifyToolLessFailure: drop the output-cap branch (the T201 cap leg reads cap=transport, not truncated).
#  21. sdk_invoker.ts judgeJsonOutcome: send params.schema instead of the transformed schema (judgeschema reads sent=raw), or drop
#      the schemaViolation check (the confidence 1.5 answer reads ok).
#  22. providers.ts osSandboxSettings: return undefined for every mode (the ossandbox leg reads sdk:on=none), send failIfUnavailable
#      false under auto (auto:yes reads false), drop denyRead (sdk:on ends false), or drop
#      `...(extra.sandbox ? { sandbox: extra.sandbox } : {})` from the query() options (the wiring grep fails).
#  23. agent_adapter.ts runTurn: push a file_change for a path the agent names in its tool call (the adapters leg's claimed file appears);
#      drop the treeChanges loop (the same leg loses calc.ts). 24. add `spawnSync("claude", ["-p", prompt])` to any file under loki-ts/src
#      outside the adapters (the direct-call grep names it).
#  25. providers/model_catalog.json agent_pins: name a version with no result file (the pin leg names it). 26. agent_adapter.ts stop(): drop
#      endProcesses, or continue(): begin with no resume id (the conform leg names time-bound or resume). 27. conformance.ts leaks(): return []
#      (the canary leg: the broken stub passes); drop .npmrc from secret-paths.json (the one-list leg).
#  28. claude_model.ts resolveLabelModel: return resolveClaudeModel(want) (the roles leg: labels follow the alias). 29. budget.ts exactIdKey: match a
#      prefix again (claude-opus-5-7 reads 5, the claude-opus-5 price). 30. sdk_invoker.ts toolLessThinking: send disabled whatever the model.
#      31. sdk_stream_parser.ts: drop answered.add (the answered leg is empty).
#  33. provider_acp.ts: drop `live &&` (the protocol leg's second turn starts with "history:"); let hello.protocolVersion be anything (the version leg);
#      return "cancelled" from grant (made.txt is never written); drop "usageGap" (the caps line).
#  34. commands/acp.ts editorLabel: read the outcome word before the exit code (the forged leg reads VERIFIED); answeredBeforeEnd: return stream as it is
#      (the raw leg gets no answers).
#  35. agent_loop.ts: maskMessage returns m (a token was sent true); toolServers reads .mcp.json from the folder (planted.txt appears); cut() keeps the old
#      messages (the old output is there); loopTurn ignores LOKI_E10_RESUME_SESSION (resumed: system user); loopAccess gives the key itself (the last loop line);
#      readReply without its check of the finish (a reply cut off half way: asked 1 times); TOO_LONG without "limit" (too long for the model: failed);
#      doctor.ts providerAuthPath without its loop branch (the record names a key the session never had);
#      onlyAlike drops the second-match check (edit tolerant twice: old error false); the span ends at the next character's start (outside bytes equal
#      false); sameFailed === 3 becomes sameFailed >= 3 (fourth true); the cut call throws the old sentence (cut sentence false); the measurement line is
#      written without the tools check (without true); loopTurn starts its own count although call.asked is given (limit over fix rounds: 0 0 0).
#  36. pins block: drop the skip.push for loki (the never-run loop record passes in silence: no SKIP line); put the loop's pin check back under the
#      never-run continue (a pin that differs from LOOP_VERSION passes).
#   9. tests/min/providers-supported.sh run_engine: keep XDG_CONFIG_HOME from the caller and give the no-key leg an
#      opencode.json with provider.openrouter there (the no-key leg starts a session; proves the isolation matters).
#  37. conformance.ts runnerPlace: return before runEnvOf, or drop place (the runner leg names it).

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
need bun
need git
cd "$ROOT" || exit 2

echo "TEST: supported providers (claude, opencode, codex, gemini, loki) and removed-provider refusal"

export LOKI_TS_ENTRY="$ROOT/loki-ts/dist/loki.js"
TO=(); command -v timeout >/dev/null 2>&1 && TO=(timeout 180)
FIX="$ROOT/tests/min/fixtures/e2e"
OCBIN="$T/ocbin"; mkdir -p "$OCBIN"
printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$ROOT/tests/min/fixtures/opencode/bin/opencode" > "$OCBIN/opencode"
# opencode sessions run only in a container (#897): these legs use the stand-in docker (tests/min/fixtures/docker), which runs a session here with what its
# docker command line allowed. Loki gives docker only PATH and HOME, so the stub's own settings come from the file each run writes under HOME.
cat > "$OCBIN/docker" <<EOF
#!/usr/bin/env bash
[ -f "\$HOME/stand-in.env" ] && . "\$HOME/stand-in.env"
exec "$ROOT/tests/min/fixtures/docker/bin/docker" "\$@"
EOF
chmod +x "$OCBIN/docker" "$OCBIN/opencode"
# stand_in <dir> [E2E_NAME=value...]: the stub settings the sessions of the next run get.
stand_in() {
    local d="$1" e; shift
    { printf 'export DOCKER_STAND_IN_OPEN=1 DOCKER_STAND_IN_LOG=%q E2E_STUB_MODE=done E2E_STUB_LOG=%q\n' "$d/docker.log" "$d/stub.log"
      for e in "$@"; do case "$e" in E2E_*) printf 'export %s=%q\n' "${e%%=*}" "${e#*=}" ;; esac; done
      printf 'export DOCKER_STAND_IN_KEEP="$(compgen -e | grep "^E2E_" | paste -sd, -)"\n'; } > "$HOME/stand-in.env"
}
expect_msg() { printf "loki: provider '%s' is no longer supported. Supported providers: claude (Claude Code CLI, or an Anthropic API key through the Agent SDK), opencode (any model, including OpenRouter via OPENROUTER_API_KEY), codex and gemini (in a container, through the Agent Client Protocol), and loki (Loki's own loop, any model behind an API, in a container). Switch with --provider claude or --provider opencode, or unset LOKI_PROVIDER." "$1"; }

# The Bash Claude provider includes this prefix even on the argv-only path.
route_wrap() {
    bash -c '. "$1/providers/model_routes.sh"; shift; loki_model_route_prefix; "${_LOKI_ROUTE_EXEC[@]+"${_LOKI_ROUTE_EXEC[@]}"}" "$@"' _ "$ROOT" "$@"
}
for entry in 'other/engine|' 'custom/engine|' 'custom/engine|file:///private/config' 'custom/engine|https://' 'custom/engine|https://models.invalid:65536'; do
    spec="${entry%%|*}"; endpoint="${entry#*|}"
    route_out="$(LOKI_MODEL_ROUTE="$spec" LOKI_MODEL_OVERRIDE=sonnet LOKI_MODEL_BASE_URL="$endpoint" route_wrap bash -c 'printf "provider invoked"' 2>&1)"; route_rc=$?
    if [ "$route_rc" = 2 ] && [[ "$route_out" == *"Set LOKI_MODEL_ROUTE"* && "$route_out" != *"provider invoked"* ]]; then
        ok "Bash model route refuses invalid configuration before provider invocation"
    else
        bad "Bash invalid route rc=$route_rc: $route_out"
    fi
done
route_out="$(LOKI_MODEL_ROUTE= LOKI_MODEL_OVERRIDE=custom/engine LOKI_MODEL_BASE_URL= route_wrap bash -c 'printf "provider invoked"' 2>&1)"; route_rc=$?
[ "$route_rc" = 2 ] && [[ "$route_out" == *"Set LOKI_MODEL_OVERRIDE"* && "$route_out" != *"provider invoked"* ]] \
    && ok "Bash model route refuses an invalid routed override" || bad "Bash routed override rc=$route_rc: $route_out"
route_out="$(LOKI_MODEL_ROUTE= LOKI_MODEL_OVERRIDE=sonnet ANTHROPIC_BASE_URL=https://inherited.invalid route_wrap bash -c 'printf "%s %s" "$LOKI_MODEL_OVERRIDE" "$ANTHROPIC_BASE_URL"')"; route_rc=$?
[ "$route_rc" = 0 ] && [ "$route_out" = "sonnet https://inherited.invalid" ] \
    && ok "Bash model route preserves a plain model override and inherited endpoint" || bad "Bash plain override rc=$route_rc: $route_out"
route_out="$(LOKI_MODEL_ROUTE=custom/other/engine LOKI_MODEL_OVERRIDE=sonnet LOKI_MODEL_BASE_URL='http://[::1]:8080/v1' route_wrap bash -c 'printf "%s %s" "$ANTHROPIC_MODEL" "$ANTHROPIC_BASE_URL"')"; route_rc=$?
[ "$route_rc" = 0 ] && [ "$route_out" = 'other/engine http://[::1]:8080/v1' ] \
    && ok "Bash model route applies valid custom endpoint and nested model ID" || bad "Bash custom override rc=$route_rc: $route_out"

# --- removed providers ------------------------------------------------------
mkdir -p "$T/empty"
for p in cline aider; do
    want="$(expect_msg "$p")"
    for form in flag eq env show info infojson models estimate; do
        case "$form" in
            flag) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" start --provider "$p" "add a function" </dev/null 2>&1)"; rc=$? ;;
            eq) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" start "--provider=$p" ./prd.md </dev/null 2>&1)"; rc=$? ;;
            env) out="$(cd "$T/empty" && LOKI_PROVIDER="$p" bash "$ROOT/bin/loki" status </dev/null 2>&1)"; rc=$? ;;
            show) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" provider show "$p" </dev/null 2>&1)"; rc=$? ;;
            info) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" provider info "$p" </dev/null 2>&1)"; rc=$? ;;
            infojson) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" provider info "$p" --json </dev/null 2>&1)"; rc=$? ;;
            models) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" provider models "$p" </dev/null 2>&1)"; rc=$? ;;
            estimate) out="$(cd "$T/empty" && bash "$ROOT/bin/loki" estimate --provider "$p" </dev/null 2>&1)"; rc=$? ;;
        esac
        if [ "$rc" -eq 2 ] && [ "$out" = "$want" ]; then ok "$p ($form): exit 2, one migration line"
        else bad "$p ($form): rc=$rc out=$(head -3 <<< "$out")"; fi
    done
done
# A removed name saved in the project: the same line plus how to clear it, on every start route and `provider show`.
hint() { printf "loki: this project saved provider '%s' in .loki/state/provider; switch it with: loki provider set claude" "$1"; }
for p in cline aider; do
    SD="$T/saved-$p"; mkdir -p "$SD/.loki/state"; printf '%s\n' "$p" > "$SD/.loki/state/provider"
    want="$(expect_msg "$p")
$(hint "$p")"
    for form in start quick engine10 route show bare bunshow bashshow; do
        case "$form" in
            start) out="$(cd "$SD" && bash "$ROOT/bin/loki" start "add a function" </dev/null 2>&1)"; rc=$? ;;
            quick) out="$(cd "$SD" && bash "$ROOT/bin/loki" quick "add a function" </dev/null 2>&1)"; rc=$? ;;
            engine10) out="$(cd "$SD" && bash "$ROOT/bin/loki" start --engine engine10 "add a function" </dev/null 2>&1)"; rc=$? ;;
            route) out="$(cd "$SD" && bash "$ROOT/bin/loki" route start "add a function" </dev/null 2>&1)"; rc=$? ;;
            show) out="$(cd "$SD" && bash "$ROOT/bin/loki" provider show </dev/null 2>&1)"; rc=$? ;;
            bare) out="$(cd "$SD" && bash "$ROOT/bin/loki" provider </dev/null 2>&1)"; rc=$? ;;
            bunshow) out="$(cd "$SD" && bun "$LOKI_TS_ENTRY" provider show </dev/null 2>&1)"; rc=$? ;;
            bashshow) out="$(cd "$SD" && bash "$ROOT/autonomy/loki" provider show </dev/null 2>&1)"; rc=$? ;;
        esac
        if [ "$rc" -eq 2 ] && [ "$out" = "$want" ]; then ok "saved $p ($form): exit 2, migration line and the provider set hint"
        else bad "saved $p ($form): rc=$rc out=$(head -3 <<< "$out")"; fi
    done
done
ts="$(cd "$ROOT/loki-ts" && bun -e 'const t = await import("./src/runner/types.ts"); process.stdout.write(t.removedSavedProviderHint("cline"))' 2>&1)"
sh="$(bash -c '. "$1/providers/loader.sh"; loki_removed_saved_provider_hint cline' _ "$ROOT")"
[ "$ts" = "$sh" ] && [ "$sh" = "$(hint cline)" ] && ok "Bun and bash saved-provider hints are byte-identical" || bad "hints differ: ts=[$ts] sh=[$sh]"
SD="$T/saved-cline"
out="$(cd "$SD" && bash "$ROOT/bin/loki" provider set claude </dev/null 2>&1 && bash "$ROOT/bin/loki" provider show </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ "$(cat "$SD/.loki/state/provider")" = "claude" ] && grep -q 'Provider:.* claude' <<< "$out" \
    && ok "loki provider set claude clears the saved removed provider (show exits 0, claude)" || bad "provider set claude: rc=$rc out=$(head -3 <<< "$out")"
# The Bun entry on its own (no bin/loki guard in front) refuses with the same line.
out="$(cd "$T/empty" && bun "$LOKI_TS_ENTRY" start --provider cline "add a function" </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg cline)" ] && ok "Bun start --provider cline (no wrapper): exit 2, migration line" || bad "Bun start --provider cline: rc=$rc out=$out"
out="$(cd "$T/empty" && LOKI_PROVIDER=aider bun "$LOKI_TS_ENTRY" estimate </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg aider)" ] && ok "Bun LOKI_PROVIDER=aider estimate (no wrapper): exit 2, migration line" || bad "Bun LOKI_PROVIDER=aider estimate: rc=$rc out=$out"
# The Bun side (direct callers: the control plane, `bun loki-ts/src/cli.ts`) says the same bytes.
ts="$(cd "$ROOT/loki-ts" && bun -e 'const t = await import("./src/runner/types.ts"); process.stdout.write(["cline","aider"].map((p) => t.removedProviderMessage(p)).join(""))' 2>&1)"
sh="$(bash -c '. "$1/providers/loader.sh"; for p in cline aider; do loki_removed_provider_message "$p"; done' _ "$ROOT")"
[ "$ts" = "$sh" ] && ok "Bun and bash removed-provider messages are byte-identical" || bad "messages differ: ts=[$ts] sh=[$sh]"
ts_list="$(cd "$ROOT/loki-ts" && bun -e 'const t = await import("./src/runner/types.ts"); console.log([...t.VALID_PROVIDERS].join(" ") + "|" + [...t.REMOVED_PROVIDERS].join(" "))' 2>&1)"
sh_list="$(bash -c '. "$1/providers/loader.sh"; echo "${SUPPORTED_PROVIDERS[*]} ${IMAGE_PROVIDERS[*]}|${REMOVED_PROVIDERS[*]}"' _ "$ROOT")"
[ "$ts_list" = "$sh_list" ] && [ "$sh_list" = "claude opencode codex gemini loki|cline aider" ] && ok "one provider list on both sides: $sh_list" || bad "lists differ: ts=$ts_list sh=$sh_list"
out="$(cd "$T/empty" && bash "$ROOT/bin/loki" estimate --provider foo </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 1 ] && grep -q "use one of: claude, opencode" <<< "$out" && ok "unknown provider: the supported list (estimate exit 1)" || bad "unknown provider: rc=$rc out=$out"

# --- claude and opencode on stubs ------------------------------------------
# run_engine <name> [env...] -- [loki args...] -> REPO, RC, OUT, D
run_engine() {
    local name="$1"; shift
    D="$T/$name"; REPO="$D/repo"; mkdir -p "$D"
    cp -R "$FIX/repo" "$REPO"
    git -C "$REPO" init -q -b main
    git -C "$REPO" config user.name e2e
    git -C "$REPO" config user.email e2e@example.invalid
    [ -z "${ENGINE_TEST:-}" ] || cp "$ENGINE_TEST" "$REPO/calc.test.ts"
    git -C "$REPO" add calc.ts calc.test.ts bunfig.toml
    git -C "$REPO" commit -q -m base
    if [ -n "${SAVED_PROVIDER:-}" ]; then mkdir -p "$REPO/.loki/state"; printf '%s\n' "$SAVED_PROVIDER" > "$REPO/.loki/state/provider"; fi
    local verb=(start); [ -n "${BARE:-}" ] && verb=()
    local envs=()
    while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
    shift
    stand_in "$D" ${envs[@]+"${envs[@]}"}
    # The opencode credential sources are cleared too (OPENCODE_CONFIG*, and XDG dirs pointed at empty paths so the
    # ~/.config and ~/.local/share fallbacks are not read either): a dev machine's own opencode setup cannot make the
    # no-key leg start a session. A leg that needs a source passes it in envs, which come later (cfgkey).
    OUT="$(cd "$REPO" && env -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_PROVIDER -u OPENROUTER_API_KEY -u LOKI_OPENCODE_MODEL \
        -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT XDG_CONFIG_HOME="$D/xdg-config" XDG_DATA_HOME="$D/xdg-data" \
        LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" E2E_STUB_MODE=done E2E_STUB_LOG="$D/stub.log" \
        LOKI_E10_PLAN=1 LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" ${envs[@]+"${envs[@]}"} \
        ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" ${verb[@]+"${verb[@]}"} "${ENGINE_TASK:-add a multiply(a, b) function to calc.ts}" --no-pr "$@" </dev/null 2>&1)"
    RC=$?
    local rid
    rid="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
    [ -n "$rid" ] && git -C "$REPO" rev-parse -q --verify "refs/heads/loki/$rid" >/dev/null && git -C "$REPO" checkout -q "loki/$rid"
}

run_engine claude PATH="$FIX/bin:$PATH" --
[ "$RC" -eq 0 ] && grep -Eq '^Outcome:[[:space:]]+VERIFIED' <<< "$OUT" && ok "claude on the stub: exit 0, Outcome VERIFIED" \
    || { bad "claude on the stub: rc=$RC"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }

# An unchanged case that was red before the fix can support the stronger receipt request.
cat > "$T/before-case.test.ts" <<'PRIOR'
import { expect, test } from "bun:test";
import * as calc from "./calc";
test("add", () => { expect(calc.add(2, 3)).toBe(5); });
test("prior order", () => {
  expect(calc.multiply(7, 8)).toBe(56);
  expect(calc.multiply(3, 4)).toBe(12);
});
PRIOR
ENGINE_TEST="$T/before-case.test.ts" run_engine prior-case PATH="$FIX/bin:$PATH" LOKI_RECORD_PRIOR_TEST=1 -- --provider claude
RID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
prior_verify() {
    CHECK="$(cd "$REPO" && env -u LOKI_RECEIPT_SIGNING_KEY LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" PATH="$FIX/bin:$PATH" \
        bash "$ROOT/bin/loki" verify --require-prior-test "$@" </dev/null 2>&1)"; CHECK_RC=$?
}
prior_verify "$RID"
[ "$RC" -eq 0 ] && [ "$CHECK_RC" -eq 0 ] && grep -q 'prior test: calc.test.ts > prior order' <<< "$CHECK" \
    && ok "a named old assertion distinguishes the base from the exact signed change" || bad "prior case did not verify (rc=$RC, verify=$CHECK_RC)"

# Check the evidence reader using copies in memory. Only the untouched engine receipt can grant a real verification.
if (cd "$ROOT/loki-ts" && CASE_RECEIPT="$REPO/.loki/runs/$RID/receipt.json" CASE_DIR="$D" bun --no-install --no-env-file -e '
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { qualifyingPriorTest } from "./src/engine10/verify_cmd.ts";
const r = await Bun.file(process.env.CASE_RECEIPT).json();
assert.equal(qualifyingPriorTest(r), "calc.test.ts > prior order");
for (const edit of [
  x => delete x.prior_test, x => x.prior_test.tree = x.base_sha, x => x.prior_test.base_sha = x.head_sha,
  x => x.prior_test.head_sha = x.base_sha, x => x.group = {}, x => x.proof.children = [],
  x => x.prior_test.proof.children = [], x => x.prior_test.schema = "unknown", x => x.prior_test.proof.candidates = [],
  x => x.checks = [], x => x.checks.forEach(c => c.n = 0), x => x.checks.forEach(c => c.provenance = "agent_authored"),
  x => x.checks.forEach(c => c.name = "bun:other.test.ts"), x => x.checks.forEach(c => c.name = "unknown:calc.test.ts"),
  ...[{ before: "pass" }, { after: "unsupported case" }, { after: "inputs unconfirmed" }, { reading: "own-test" }, { author: "change" },
    { statement: null }, { rests_on: { kept: [], invented: [] } }].map(bad => x => x.prior_test.proof.candidates.forEach(c => Object.assign(c, bad)))
]) { const sample = structuredClone(r); edit(sample); assert.equal(qualifyingPriorTest(sample), null); }
for (const what of ["edit","clear"]) {
  const sample = structuredClone(r), dir = process.env.CASE_DIR + "/" + what;
  if (what === "edit") sample.prior_test.proof.stands = false; else delete sample.prior_test;
  mkdirSync(dir); writeFileSync(dir + "/receipt.json", JSON.stringify(sample));
}
'); then ok "missing, unsupported, child and unrelated evidence cannot qualify"
else bad "invalid prior-test evidence passed"; fi
for altered in edit clear; do
    prior_verify "$D/$altered/receipt.json"
    [ "$CHECK_RC" -eq 1 ] && grep -q 'receipt_sha256 mismatch' <<< "$CHECK" \
        && ok "$altered prior-test evidence breaks the receipt signature" || bad "prior test $altered was not detected (rc=$CHECK_RC)"
done

# A stopped run cannot change its model or provider and still call the result the original model's work.
run_engine pin-resume PATH="$FIX/bin:$PATH" LOKI_E10_CAP_S=1800 E2E_STUB_LIMIT=implement E2E_STUB_LIMIT_MARK="$T/paused" -- --provider claude --session-model sonnet
resume_pinned() {
    OUT="$(cd "$REPO" && env -u LOKI_PROVIDER -u LOKI_MODEL_OVERRIDE -u LOKI_SESSION_MODEL -u LOKI_RECEIPT_SIGNING_KEY \
        XDG_CONFIG_HOME="$D/xdg-config" XDG_DATA_HOME="$D/xdg-data" PATH="$FIX/bin:$PATH" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" \
        E2E_STUB_MODE=done E2E_STUB_ROUTE_LOG="$D/resume.log" bash "$ROOT/bin/loki" start --resume "$RID" --no-pr "$@" </dev/null 2>&1)"
    RC=$?
}
RID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
if [ -s "$D/resume.log" ] || [ -z "$RID" ] || ! grep -Eq '^Outcome:[[:space:]]+Stopped$' <<< "$OUT"; then
    bad "model resume: no stopped run"
else
    [ -s "$D/k.pem" ] && tail -1 "$REPO/.loki/runs/$RID/events.jsonl" | grep -q '"type":"log.sealed"' \
        && ok "a first stop has its own signed checkpoint" || bad "first stop has no signed checkpoint"
    resume_pinned --isolation invalid
    [ "$RC" -eq 2 ] && [ ! -s "$D/resume.log" ] && grep -q -- '--isolation' <<< "$OUT" \
        && ok "an invalid isolation flag is refused on resume" || bad "invalid isolation was ignored (rc=$RC)"
    resume_pinned --session-model opus
    [ "$RC" -eq 4 ] && [ ! -s "$D/resume.log" ] && grep -q 'model' <<< "$OUT" \
        && ok "a new model is refused before any resumed call" || bad "a changed model resumed the run (rc=$RC)"
    resume_pinned --provider opencode
    [ "$RC" -eq 2 ] && [ ! -s "$D/resume.log" ] && grep -q -- '--provider claude' <<< "$OUT" \
        && ok "a provider switch is refused and says how to go on or start over" || bad "a changed provider resumed the run or said no next step (rc=$RC)"
    resume_pinned
    [ "$RC" -eq 0 ] && grep -Eq '^Outcome:[[:space:]]+VERIFIED$' <<< "$OUT" && grep -q '^implement .* model=sonnet ' "$D/resume.log" \
        && ok "a plain resume passes the stored model to the CLI" || bad "resume lost the run's requested model (rc=$RC)"
    # Check the final receipt and all earlier checkpoints on the exact branch.
    CHECK="$(cd "$REPO" && git checkout -q "loki/$RID" && env -u LOKI_RECEIPT_SIGNING_KEY LOKI_RECEIPT_SIGNING_KEY_FILE="$D/k.pem" \
        PATH="$FIX/bin:$PATH" bash "$ROOT/bin/loki" verify "$RID" </dev/null 2>&1)"; CHECK_RC=$?
    [ "$CHECK_RC" -eq 0 ] && grep -qx 'verdict: VERIFIED' <<< "$CHECK" \
        && ok "a first stopped run verifies independently after resume" || bad "verification of resumed first run failed (rc=$CHECK_RC)"
fi

# An unusable signing location leaves an authentically unsigned stop. It must stay held even when the location is usable again.
mkdir -p "$T/pin-unsigned/k.pem"
run_engine pin-unsigned PATH="$FIX/bin:$PATH" LOKI_E10_CAP_S=1800 E2E_STUB_LIMIT=implement E2E_STUB_LIMIT_MARK="$T/paused-unsigned" -- --provider claude --session-model sonnet
RID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["run_id"])' "$REPO/.loki/engine.json" 2>/dev/null)"
if [ -z "$RID" ] || ! grep -Eq '^Outcome:[[:space:]]+Stopped$' <<< "$OUT" || ! mv "$D/k.pem" "$D/blocked-directory"; then
    bad "no unsigned first stop to test"
else
    resume_pinned
    [ "$RC" -eq 2 ] && [ ! -s "$D/resume.log" ] && [ ! -f "$D/k.pem" ] && grep -q 'seal' <<< "$OUT" \
        && ok "an unsigned stop is refused before a resumed call" || bad "resumed an unsigned stop (rc=$RC)"
fi

# Model selectors are launch inputs. Exercise older named runs, explicit defaults and invalid records without starting a session.
if (cd "$ROOT/loki-ts" && bun --no-install --no-env-file -e '
import assert from "node:assert/strict";
import { checkInputs, resumeCheckEnv, resumeModelEnv, resumeModelInputs } from "./src/util/run_outputs.ts";
import { isolationMode } from "./src/engine10/supervisor.ts";
for (const provider of ["opencode", "codex", "gemini", "loki"]) {
  for (const boundary of ["none", "checkout,host", "worktree,container"]) assert.equal(isolationMode(null, { LOKI_ISOLATION: boundary }, provider).container, true);
  assert.match(isolationMode("bad", {}, provider).error, /--isolation/);
}
assert.equal(isolationMode(null, { LOKI_ISOLATION: "none" }, "claude").container, false);
assert.equal(isolationMode("container", { LOKI_ISOLATION: "none" }, "claude").container, true);
import { PROVIDER_DEFAULT_MODEL } from "./src/util/claude_model.ts";
const base = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.HOME + "/empty", XDG_DATA_HOME: process.env.HOME + "/empty" };
const bind = (provider, model, e) => ({ provider, model, requested_model: model, model_override_applied: Boolean(e.LOKI_MODEL_OVERRIDE), model_inputs: resumeModelInputs(provider, { ...base, ...e }) });
const read = (st, e = {}) => resumeModelEnv(st, { ...base, ...e });
const refused = async (st, e = {}) => assert.ok((await read(st, e)).error);
const prior = { provider: "claude", model: "sonnet" }, cc = bind("claude", "sonnet", { LOKI_SESSION_MODEL: "sonnet" });
assert.equal((await read(prior)).env.LOKI_SESSION_MODEL, "sonnet");
assert.equal((await read(cc)).env.LOKI_SESSION_MODEL, "sonnet");
assert.equal((await read({ provider: "claude", model: PROVIDER_DEFAULT_MODEL })).env.LOKI_SESSION_MODEL, undefined);
assert.equal((await read(bind("claude", PROVIDER_DEFAULT_MODEL, {}))).env.LOKI_SESSION_MODEL, undefined);
const set = checkInputs({ LOKI_E10_WALL: "1", LOKI_REVIEW_PROVIDER: "claude", LOKI_WALL_HOLDOUT_RATIO: "0.4", LOKI_E10_REPRO: "1", LOKI_E10_SELF_REVIEW: "always", PATH: "/x", LOKI_REVIEW_DEFAULT: "$(x)" });
assert.deepEqual(Object.keys(set).sort(), ["LOKI_E10_REPRO", "LOKI_E10_SELF_REVIEW", "LOKI_E10_WALL", "LOKI_REVIEW_PROVIDER", "LOKI_WALL_HOLDOUT_RATIO"]);
assert.equal(resumeCheckEnv(set, {}).LOKI_E10_WALL, "1");
assert.equal(resumeCheckEnv({ LOKI_E10_WALL: "0" }, { LOKI_E10_WALL: "1" }).LOKI_E10_WALL, "1");
assert.equal(resumeCheckEnv({ LOKI_E10_WALL: "0" }, { LOKI_E10_CASCADE_V0: "1" }).LOKI_E10_WALL, undefined);
assert.equal(resumeCheckEnv({ LOKI_REVIEW_PROVIDER: "off" }, { LOKI_REVIEW_DEFAULT: "1" }).LOKI_REVIEW_PROVIDER, undefined);
assert.equal(resumeCheckEnv({ PATH: "/evil" }, { PATH: "/bin" }).PATH, "/bin");
const custom = bind("claude", "team-code", { LOKI_MODEL_OVERRIDE: "team-code" });
assert.equal((await read(custom)).env.LOKI_MODEL_OVERRIDE, "team-code");
await refused(custom, { LOKI_MODEL_OVERRIDE: "other-code" });
const oc = (host) => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { shop: { options: { baseURL: "https://" + host + "/v1" } } } }) });
const site = oc("shop.invalid"), pin = "shop/local", model = { LOKI_OPENCODE_MODEL: pin }, other = bind("opencode", pin, { ...site, ...model });
assert.equal((await read(other, site)).env.LOKI_OPENCODE_MODEL, pin);
assert.equal((await read({ provider: "opencode", model: pin }, site)).env.LOKI_OPENCODE_MODEL, pin);
await refused(other, oc("other.invalid"));
await refused(other, { ...site, LOKI_OPENCODE_MODEL: "shop/other" });
await refused(other, { ...site, LOKI_OPENCODE_FLAGS: "-m shop/other" });
for (const e of [{ LOKI_SESSION_MODEL: "opus" }, { LOKI_MODEL_OVERRIDE: "opus" }, { LOKI_ROLE_DEV: "opus" }, { LOKI_MODELS: "dev=opus" }, { LOKI_PROVIDER: "opencode" }]) await refused(cc, e);
for (const broken of [{}, { model: "" }, { model: "not a model" }, { model_override_applied: "true" }, { provider: null }, { provider: "bad" }, { requested_model: "opus" }, { model_inputs: null },
  { model_inputs: { ...cc.model_inputs, key: "PATH" } }, { model_inputs: { ...cc.model_inputs, sha256: "x" } }, { model_policy: { adapter: "claude", build: [] } }, { model_policy: { adapter: "claude", build: ["sonnet"] } }])
  await refused(Object.keys(broken).length ? { ...cc, ...broken } : {});
'); then ok "the recorded provider and model survive a restart and cannot be changed by settings or a malformed record"
else bad "restoring provider and model settings"; fi


# A text task takes the work road on opencode too, so its author is asked for a proof script (engine10/types.ts issueRunBrief). The stub writes a test of its own in
# these legs, which never counts for the label: that rests on the script of a session that did not write the change (stages/implement.ts outsideDue). Loki runs that script in check containers, where
# LOKI_PROOF_TOKEN is the random mark of one run's result lines and no credential.
run_engine opencode E2E_OPENCODE_TEST=1 PATH="$OCBIN:$FIX/bin:$PATH" OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/opencode/oc.log" \
    -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
if [ -s "$T/opencode/oc.log" ]; then
    grep -qx 'argv=--auto -m openrouter/deepseek/deepseek-v3.2.* key=set' "$T/opencode/oc.log" \
        && ! grep -qv 'argv=--auto -m openrouter/deepseek/deepseek-v3.2.* key=set' "$T/opencode/oc.log" \
        && ok "opencode on the stub: every session ran 'opencode run --auto -m openrouter/deepseek/deepseek-v3.2' with OPENROUTER_API_KEY" \
        || { bad "opencode argv or key wrong:"; sed 's/^/    | /' "$T/opencode/oc.log" | head -5; }
else
    bad "opencode on the stub: the stub never ran (rc=$RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'
fi
grep -q 'export function multiply' "$REPO/calc.ts" && ok "opencode on the stub: the implement session's change landed" \
    || { bad "opencode on the stub: calc.ts has no multiply() (rc=$RC)"; printf '%s\n' "$OUT" | tail -12 | sed 's/^/    | /'; }
[ "$RC" -eq 0 ] && ok "opencode on the stub: exit 0" || bad "opencode on the stub exited $RC"
oc_n="$(wc -l < "$T/opencode/oc.log" 2>/dev/null | tr -d ' ')"; ct_n="$(grep -c '^run --rm .* --name loki-session-' "$D/docker.log" 2>/dev/null)"; up_n="$(grep -c '^run --detach .*-egress ' "$D/docker.log" 2>/dev/null)"
[ "${oc_n:-0}" -gt 0 ] && [ "$ct_n" = "$oc_n" ] && [ "$up_n" = "$oc_n" ] && ! grep '^session HOME: ' "$D/docker.log" | grep -qF "$HOME" && ! grep '^session env: ' "$D/docker.log" | sed 's/LOKI_PROOF_TOKEN//g' | grep -qE '(TOKEN|SECRET|AWS_|ANTHROPIC_|CLAUDE_CODE_)' \
    && ok "opencode on the stub: all $oc_n sessions ran in a container of their own, each behind its own proxy, with an empty HOME and no credential but the model's key" \
    || { bad "opencode boundary: sessions=$oc_n containers=$ct_n proxies=$up_n"; grep '^session ' "$D/docker.log" | head -3 | cut -c1-300 | sed 's/^/    | /'; }
grep -Eq '^isolation: container \(docker stand-in loki-mode:sandbox\); sessions and checks in containers; network: openrouter.ai:443 and the package registries only; model login: held outside the session by the proxy' <<< "$OUT" \
    && ok "opencode on the stub: the start lines name the container and the one endpoint" || { bad "opencode start line: $(grep -i isolation <<< "$OUT" | head -2)"; }
# S1b FINISH-LINE is claude only: on opencode an implement reply with no finish line is not resumed, gets no finish key and exits done, as before S1b.
run_engine opencode-nofinish PATH="$OCBIN:$FIX/bin:$PATH" OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/opencode-nofinish/oc.log" E2E_STUB_NOFINISH=once \
    -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
OCF="$(python3 -I -c 'import json,sys,glob
ev = glob.glob(sys.argv[1] + "/.loki/runs/*/events.jsonl")
d = next((json.loads(l)["data"] for l in open(ev[0]) if "\"stage.completed\"" in l and "\"implement\"" in l), None) if ev else None
print("none" if d is None else "%s|%s|%s" % ("finish" in d, d.get("exit"), sum(1 for l in open(ev[0]) if "\"s1b.resumed\"" in l)))' "$REPO" 2>/dev/null)"
[ "$OCF" = "False|done|0" ] && ok "opencode S1b: claude only, so an opencode reply with no finish line is not resumed and exits done as before (rc=$RC)" \
    || { bad "opencode S1b: implement record '$OCF' (want False|done|0: no finish key, exit done, no s1b event), rc=$RC"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
[ "$RC" -eq 6 ] && grep -Eq '^Outcome:[[:space:]]+NOT PROVEN' <<< "$OUT" && ok "opencode on the stub: a change whose session wrote no test is NOT PROVEN (exit 6)" || bad "opencode with no test of the change: rc=$RC"

# OUTSIDE CHECK on opencode, on a repository whose own test knows nothing of multiply and with an author's test that passes on a right and a wrong multiply alike
# (2 times 2): the outside session's script decides, a wrong change goes back to its author once, and with no script the run is held.
printf 'import { expect, test } from "bun:test";\nimport { add } from "./calc";\n\ntest("add", () => {\n  expect(add(2, 3)).toBe(5);\n});\n' > "$T/add-only.test.ts"
for leg in right wrong noscript; do
    case "$leg" in right) ow=(E2E_STUB_MODE=done) ;; wrong) ow=(E2E_STUB_MODE=wrong) ;; noscript) ow=(E2E_STUB_PROVER=off) ;; esac
    ENGINE_TEST="$T/add-only.test.ts" run_engine "ow-$leg" E2E_OPENCODE_TEST=weak PATH="$OCBIN:$FIX/bin:$PATH" OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/ow-$leg/oc.log" "${ow[@]}" \
        E2E_STUB_PROMPT_LOG="$T/ow-$leg/prompt" -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
    v="$(grep -E '^Outcome:' <<< "$OUT" | tr -s ' ')"; s="$(tr '\n' ' ' < "$D/stub.log")"; case "$leg:$v:$s" in
        right:"Outcome: VERIFIED":"plan implement review prover other other ")
            # The opencode stub sees each reader's combined prompt as "other". Require the two
            # independent wall readers in the session events, never two arbitrary extra calls.
            python3 -I -c 'import json,sys
events = [e for e in map(json.loads, open(sys.argv[1])) if e["type"] == "session.started"]
stages = [e["stage"] for e in events]
readers = sorted(e["data"]["session_id"].rsplit("-", 1)[-1] for e in events if e["stage"] == "wall")
sys.exit(0 if stages == ["plan", "implement", "seal", "prove", "wall", "wall"] and readers == ["reader1", "reader2"] else 1)' "$REPO"/.loki/runs/*/events.jsonl \
                && ok "OUTSIDE opencode: the independent proof and two value readers verify a right change" \
                || bad "OUTSIDE opencode: expected plan, implement, the early review, prove and both wall reader sessions" ;;
        wrong:"Outcome: NOT PROVEN":"plan implement implement implement prover implement prover ") ok "OUTSIDE opencode: a wrong change its author's own test passes goes back to its author and is NOT PROVEN ($s)" ;;
        noscript:"Outcome: NOT PROVEN":"plan implement review prover prover ") grep -q 'no proof script: the independent proof session' "$REPO"/.loki/runs/*/receipt.json && ok "OUTSIDE opencode: an outside session that leaves no script holds the run and says so" || bad "OUTSIDE opencode noscript: no hold in plain words" ;;
        *) bad "OUTSIDE opencode $leg gave: $v (sessions $s)" ;; esac
done

# oc_road <name>: the road on run.started, then each acceptance line's status in the receipt of that run.
oc_road() { python3 -I -c 'import json,sys,glob
d = glob.glob(sys.argv[1] + "/.loki/runs/*")[0]
road = next(e["data"].get("road") for e in map(json.loads, open(d + "/events.jsonl")) if e["type"] == "run.started")
lines = json.load(open(d + "/receipt.json")).get("issue_acceptance") or []
print("road=%s lines=%s" % (road, ",".join(sorted({str(x.get("status")) for x in lines})) or "none"))' "$T/$1/repo" 2>/dev/null; }
# The wrong change of the loop above: a prose task on the work road, its author asked for the proof script, held on its acceptance line.
ocr="$(oc_road ow-wrong)"
[ "$ocr" = "road=work lines=unmet" ] && grep -qF 'Put your proof in one script at exactly $LOKI_SCRATCH/loki-proof.sh' "$T/ow-wrong/prompt.implement0" 2>/dev/null \
    && ok "opencode prose task: the work road, the brief asks for the proof script, and the unmet acceptance line holds the label" \
    || bad "opencode prose task on the work road gave: $ocr, proof script named in the brief: $(grep -cF 'loki-proof.sh' "$T/ow-wrong/prompt.implement0" 2>/dev/null)"
# Either opt-out keeps an opencode prose task on the plain road: no acceptance lines and no proof script asked of its author.
for knob in LOKI_E10_ONE_ROAD LOKI_E10_PROVE_BY_RUNNING; do
    run_engine "plain-$knob" E2E_OPENCODE_TEST=1 PATH="$OCBIN:$FIX/bin:$PATH" OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/plain-$knob/oc.log" \
        E2E_STUB_PROMPT_LOG="$T/plain-$knob/prompt" "$knob=0" -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
    ocr="$(oc_road "plain-$knob")"
    [ "$ocr" = "road=text lines=none" ] && [ -s "$T/plain-$knob/prompt.implement0" ] && ! grep -qF 'loki-proof.sh' "$T/plain-$knob/prompt.implement0" \
        && ok "opencode prose task with $knob=0: the plain road, no lines, no proof script asked" \
        || bad "opencode with $knob=0 gave: $ocr (rc=$RC)"
done
# --isolation none on opencode: its sessions stay in containers (no other boundary exists), and the checks of an agent that runs only in one go in a container too (engine10/supervisor.ts), "none" or not.
ENGINE_TEST="$T/add-only.test.ts" run_engine oc-none E2E_OPENCODE_TEST=weak PATH="$OCBIN:$FIX/bin:$PATH" OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/oc-none/oc.log" \
    -- --provider opencode --model openrouter/deepseek/deepseek-v3.2 --isolation none
python3 -I -c 'import json,sys
sys.exit(0 if any(e["type"] == "proof.rerun" and (e["data"].get("proved") or 0) > 0 for e in map(json.loads, open(sys.argv[1]))) else 1)' "$REPO"/.loki/runs/*/events.jsonl 2>/dev/null \
    && grep -q '^run .*--name loki-session-' "$D/docker.log" && grep -q '^run .*--name loki-check-.*--network none .*bun test' "$D/docker.log" \
    && grep -q '^run .*--name loki-check-.*--network none .*loki-run-marker .*loki-proof.sh' "$D/docker.log" \
    && ok "opencode --isolation none: the proof script is re-run and passes; sessions and checks stay in containers, the tests and the proof with no network" \
    || { bad "opencode --isolation none: rc=$RC check containers=$(grep -c '^run .*--name loki-check-' "$D/docker.log" 2>/dev/null)"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }

# The project's saved provider reaches the engine: every session (the stub opencode hands each to the stub claude, so the
# claude log counts all sessions) went through opencode, on `loki start` and on a bare `loki "task"`.
for form in start bare; do
    SAVED_PROVIDER=opencode BARE="$([ "$form" = bare ] && echo 1)" run_engine "saved-$form" E2E_OPENCODE_TEST=1 PATH="$OCBIN:$FIX/bin:$PATH" \
        OPENROUTER_API_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/saved-$form/oc.log" --
    oc="$(wc -l < "$T/saved-$form/oc.log" 2>/dev/null | tr -d ' ')"; all="$(wc -l < "$T/saved-$form/stub.log" 2>/dev/null | tr -d ' ')"
    [ "$RC" -eq 0 ] && [ "${oc:-0}" -gt 0 ] && [ "$oc" = "$all" ] && ok "saved opencode ($form): all $all sessions ran on opencode" \
        || { bad "saved opencode ($form): rc=$RC opencode=${oc:-0} of ${all:-0} sessions"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'; }
done
G="$T/saved-git"; mkdir -p "$G" && git -C "$G" init -q -b main && git -C "$G" config user.name e && git -C "$G" config user.email e@x.invalid \
    && printf 'x\n' > "$G/a.txt" && git -C "$G" add a.txt && git -C "$G" commit -q -m base && mkdir -p "$G/.loki/state"
printf 'opencode\n' > "$G/.loki/state/provider"
out="$(cd "$G" && env -u LOKI_PROVIDER OPENROUTER_API_KEY=sk-or-test-not-a-key PATH="$OCBIN:$PATH" bash "$ROOT/bin/loki" start --dry-run "add a function" </dev/null 2>&1)"
grep -q 'dry-run: provider opencode,' <<< "$out" && ok "start --dry-run names the saved provider (opencode)" || bad "dry-run saved: $(printf '%s' "$out" | tail -2)"
out="$(cd "$G" && LOKI_PROVIDER=claude PATH="$FIX/bin:$PATH" bash "$ROOT/bin/loki" start --dry-run "add a function" </dev/null 2>&1)"
grep -q 'dry-run: provider claude,' <<< "$out" && ok "LOKI_PROVIDER wins over the saved provider (dry-run claude)" || bad "dry-run env over saved: $(printf '%s' "$out" | tail -2)"
printf 'cline\n' > "$G/.loki/state/provider"
out="$(cd "$G" && env -u LOKI_PROVIDER bash "$ROOT/bin/loki" "add a function" --no-pr </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg cline)
$(hint cline)" ] && ok "bare loki \"task\" with cline saved: exit 2, migration line and hint" || bad "bare saved cline: rc=$rc out=$(head -3 <<< "$out")"
out="$(cd "$G" && env -u LOKI_PROVIDER bash "$ROOT/bin/loki" start --dry-run "add a function" </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg cline)
$(hint cline)" ] && ok "start --dry-run with cline saved: exit 2, migration line and hint" || bad "dry-run saved cline: rc=$rc out=$(head -3 <<< "$out")"
printf 'cline\r\n' > "$G/.loki/state/provider"
out="$(cd "$G" && env -u LOKI_PROVIDER bash "$ROOT/bin/loki" start "add a function" </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg cline)
$(hint cline)" ] && ok "a CRLF-saved cline reads as cline (start: migration line and hint)" || bad "CRLF saved: rc=$rc out=$(printf '%s' "$out" | od -c | head -3)"

# Every entry point reads the order flag > LOKI_PROVIDER > saved > claude: show, list and status name the env value, and
# `loki plan` and `loki estimate` use the saved project choice instead of claude.
printf 'opencode\n' > "$G/.loki/state/provider"
for form in bashshow bunshow bashlist bunlist; do
    case "$form" in
        bashshow) out="$(cd "$G" && LOKI_PROVIDER=claude bash "$ROOT/autonomy/loki" provider show </dev/null 2>&1)"; want='Provider:.* claude$' ;;
        bunshow) out="$(cd "$G" && LOKI_PROVIDER=claude bun "$LOKI_TS_ENTRY" provider show </dev/null 2>&1)"; want='Provider:.* claude$' ;;
        bashlist) out="$(cd "$G" && LOKI_PROVIDER=claude bash "$ROOT/autonomy/loki" provider list </dev/null 2>&1)"; want='^ *claude .*\(current\)' ;;
        bunlist) out="$(cd "$G" && LOKI_PROVIDER=claude bun "$LOKI_TS_ENTRY" provider list </dev/null 2>&1)"; want='^ *claude .*\(current\)' ;;
    esac
    clean="$(printf '%s' "$out" | sed $'s/\x1b\\[[0-9;]*m//g')"
    if grep -qE "$want" <<< "$clean" && ! printf '%s\n' "$clean" | grep -E '^ *opencode .*\(current\)' >/dev/null; then ok "LOKI_PROVIDER=claude over saved opencode ($form): shows claude"
    else bad "env over saved ($form): $(head -4 <<< "$clean")"; fi
done
out="$(cd "$G" && env -u LOKI_PROVIDER bash "$ROOT/autonomy/loki" provider show </dev/null 2>&1)"
grep -q 'Provider:.* opencode' <<< "$out" && ok "saved opencode with no LOKI_PROVIDER: provider show names opencode" || bad "show saved: $(head -3 <<< "$out")"
mkdir -p "$T/plan"; rm -f "$T/plan/oc.log"; stand_in "$T/plan" "E2E_OPENCODE_LOG=$T/plan/oc.log"
out="$(cd "$G" && rm -rf .loki/specs && env -u LOKI_PROVIDER OPENROUTER_API_KEY=sk-or-test-not-a-key PATH="$OCBIN:$FIX/bin:$PATH" E2E_OPENCODE_LOG="$T/plan/oc.log" "${TO[@]}" bash "$ROOT/bin/loki" plan "add a function" --spec </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -s "$T/plan/oc.log" ] && ok "loki plan --spec with opencode saved runs its session on opencode" || bad "plan saved opencode: rc=$rc sessions=$(wc -l < "$T/plan/oc.log" 2>/dev/null || echo 0) out=$(printf '%s' "$out" | tail -2)"
# plan's own options. The session runner is a stand-in that throws, so no model session can start whatever the parsing does.
cat > "$T/plan/args.ts" <<EOF
const { main } = await import("$ROOT/loki-ts/src/contrib/plan_cmd.ts");
const none = async (): Promise<never> => { throw new Error("no session in this test"); };
process.exit(await main(process.argv.slice(2), new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : none) }) as never));
EOF
out="$(cd "$G" && rm -rf .loki/specs && env -u LOKI_BUDGET_LIMIT LOKI_PROVIDER=claude "${TO[@]}" bun "$T/plan/args.ts" "add a function" --spec --max-cost=5 </dev/null 2>&1)"; rc=$?
grep -qF 'cap $5.00 (--max-cost)' <<< "$out" && ok "loki plan --max-cost=5 is the cap" || bad "plan --max-cost=5: rc=$rc out=$(head -3 <<< "$out")"
out="$(cd "$G" && rm -rf .loki/specs && env LOKI_PROVIDER=claude "${TO[@]}" bun "$T/plan/args.ts" "add a function" --spec --no-such-option </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && grep -qF 'unknown option --no-such-option' <<< "$out" && ok "loki plan: an unknown option exits 2" || bad "plan unknown option: rc=$rc out=$(head -3 <<< "$out")"
printf 'cline\n' > "$G/.loki/state/provider"
out="$(cd "$G" && env -u LOKI_PROVIDER bun "$LOKI_TS_ENTRY" estimate </dev/null 2>&1)"; rc=$?
[ "$rc" -eq 2 ] && [ "$out" = "$(expect_msg cline)
$(hint cline)" ] && ok "loki estimate with cline saved: exit 2, migration line and hint" || bad "estimate saved cline: rc=$rc out=$(head -3 <<< "$out")"
printf 'bogus\n' > "$G/.loki/state/provider"
out="$(cd "$G" && env -u LOKI_PROVIDER bash "$ROOT/bin/loki" route start "add a function" </dev/null 2>&1)"; rc=$?
[ "$rc" -ne 0 ] && grep -q "saved provider 'bogus' in .loki/state/provider" <<< "$out" && ok "route: an unknown saved provider says it is the saved one and how to clear it" || bad "route unknown saved: rc=$rc out=$(head -3 <<< "$out")"
printf 'opencode\n' > "$G/.loki/state/provider"

run_engine nokey PATH="$OCBIN:$FIX/bin:$PATH" E2E_OPENCODE_LOG="$T/nokey/oc.log" -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
[ "$RC" -ne 0 ] && [ ! -s "$T/nokey/oc.log" ] && grep -q 'export OPENROUTER_API_KEY' <<< "$OUT" \
    && ok "opencode openrouter model with no key: refused before any session, names OPENROUTER_API_KEY" \
    || { bad "no-key run: rc=$RC sessions=$(wc -l < "$T/nokey/oc.log" 2>/dev/null || echo 0)"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'; }

# opencode also takes the OpenRouter key from its config (provider.openrouter, often "{env:NAME}"): a JSONC global config
# with a comment lets the run start with no OPENROUTER_API_KEY.
mkdir -p "$T/cfg/opencode"
printf '{\n  // OpenRouter via config, key from another env var\n  "provider": { "openrouter": { "options": { "apiKey": "{env:MY_OR_KEY}" } } },\n}\n' > "$T/cfg/opencode/opencode.jsonc"
run_engine cfgkey PATH="$OCBIN:$FIX/bin:$PATH" XDG_CONFIG_HOME="$T/cfg" MY_OR_KEY=sk-or-test-not-a-key E2E_OPENCODE_LOG="$T/cfgkey/oc.log" -- --provider opencode --model openrouter/deepseek/deepseek-v3.2
[ -s "$T/cfgkey/oc.log" ] && ! grep -q 'needs OpenRouter credentials' <<< "$OUT" \
    && ok "opencode openrouter key in opencode.jsonc (provider.openrouter): the run starts" \
    || { bad "config-file key: refused or no session (rc=$RC)"; printf '%s\n' "$OUT" | tail -6 | sed 's/^/    | /'; }
# Every other source, straight against the preflight check: only "no source at all" refuses; an unreadable config warns.
mkdir -p "$T/src/home" "$T/src/proj" "$T/src/bad"
printf '{"provider":{"openrouter":{}}}' > "$T/src/proj/opencode.json"
printf '{"provider": {"openrouter": ' > "$T/src/bad/opencode.json"
printf '{"provider":{"openrouter":{"options":{"apiKey":"sk-or-SECRETVALUE"}}}}' > "$T/src/explicit.json"
srcs="$(cd "$ROOT/loki-ts" && T="$T" bun -e '
const { providerLoginIssue } = await import("./src/commands/doctor.ts");
const T = process.env.T, base = { HOME: `${T}/src/home`, LOKI_OPENCODE_MODEL: "openrouter/deepseek/deepseek-v3.2" };
const kind = (env, repo) => { const r = providerLoginIssue("opencode", "opencode", { ...base, ...env }, repo); return r?.fatal ? "fatal" : r?.warn ? "warn" : "ok"; };
const all = JSON.stringify([providerLoginIssue("opencode", "opencode", { ...base, OPENCODE_CONFIG: `${T}/src/explicit.json` })]);
console.log([kind({}), kind({ OPENCODE_CONFIG_CONTENT: "{\"provider\":{\"openrouter\":{\"options\":{\"apiKey\":\"sk-or-SECRETVALUE\"}}}}" }),
  kind({ OPENCODE_CONFIG: `${T}/src/explicit.json` }), kind({}, `${T}/src/proj`), kind({}, `${T}/src/bad`),
  kind({ OPENCODE_CONFIG_CONTENT: "{\"provider\":{\"anthropic\":{}}}" }), all.includes("SECRETVALUE") ? "leak" : "noleak"].join(" "));' 2>&1)"
[ "$srcs" = "fatal ok ok ok warn fatal noleak" ] \
    && ok "OpenRouter sources: none refuses; OPENCODE_CONFIG_CONTENT, OPENCODE_CONFIG and project opencode.json pass; an unparseable config warns; no value printed" \
    || bad "OpenRouter sources (none content config project unparseable other-provider leak): $srcs"

# --- codex and gemini: reached through the Agent Client Protocol, in a container (#943, #944) ---------------------------------------------
# No key: one line and nothing runs. With one: the engine starts every session in a container that holds the protocol's agent, the key and no other
# credential, and the stub agent's change lands. codex-acp on PATH here is the stub agent (fixtures/acp/agent.ts); its model is the suite's stand-in.
run_engine codex-nokey PATH="$OCBIN:$FIX/bin:$PATH" OPENAI_API_KEY= CODEX_API_KEY= -- --provider codex
[ "$RC" -eq 2 ] && grep -q 'codex sessions run only in a container, but no API key for codex is here; export OPENAI_API_KEY' <<< "$OUT" && ! grep -q '^run --rm ' "$D/docker.log" 2>/dev/null \
    && ok "codex without a key: exit 2, one line that names the key, no session" || { bad "codex without a key: rc=$RC"; tail -5 <<< "$OUT" | sed 's/^/    | /'; }
run_engine gemini-nokey PATH="$OCBIN:$FIX/bin:$PATH" GEMINI_API_KEY= -- --provider gemini
[ "$RC" -eq 2 ] && grep -q 'gemini sessions run only in a container, but no API key for gemini is here; export GEMINI_API_KEY' <<< "$OUT" && ! grep -q '^run --rm ' "$D/docker.log" 2>/dev/null \
    && ok "gemini without a key: exit 2, one line that names the key, no session" || { bad "gemini without a key: rc=$RC"; tail -5 <<< "$OUT" | sed 's/^/    | /'; }
gm="$(cd "$ROOT/loki-ts" && GEMINI_API_KEY=k bun -e 'const { resolveAdapter } = await import("./src/runner/providers.ts"), { agentAccess, PROTOCOL_AGENTS } = await import("./src/runner/provider_acp.ts");
const a = await resolveAdapter("gemini"), x = agentAccess("gemini", { GEMINI_API_KEY: "k", LOKI_ACP_MODEL: "m1" }), at = agentAccess("gemini", { GEMINI_API_KEY: "k", GOOGLE_GEMINI_BASE_URL: "http://localhost:9" });
console.log([a.name, a.capabilities().sandboxModes.join("+"), x.endpoint, Object.keys(x.env).join("+"), at.env.GOOGLE_GEMINI_BASE_URL, PROTOCOL_AGENTS.gemini.command("m1").join(" "), PROTOCOL_AGENTS.gemini.settings("m1", {}).GEMINI_CLI_TRUST_WORKSPACE].join(" | "));' 2>&1)"
[ "$gm" = "gemini | container | generativelanguage.googleapis.com:443 | GEMINI_API_KEY+LOKI_ACP_MODEL | http://host.docker.internal:9 | gemini --acp --model m1 | false" ] \
    && ok "gemini: a container only, its key and its model id only, its own endpoint, started in protocol mode in a folder it does not trust" || bad "gemini adapter: $gm"
lane="$(env -u LOKI_MODEL_ROUTE LOKI_MODEL_OVERRIDE=fable ANTHROPIC_BASE_URL=http://127.0.0.1:9 bash -c '. "$1/providers/model_routes.sh"; printf "sh=%s " "$(loki_model_route_lane_label)"; cd "$1/loki-ts" && bun -e "const m = await import(\"./src/providers/model_routes.ts\"); console.log(\"ts=\" + m.gatewayLaneLabel())"' _ "$ROOT" 2>&1)"
[ "$lane" = "sh= ts=null" ] && ok "gateway lane: the fable alias is a Claude model, not a gateway one" || bad "gateway lane for fable: $lane"

gl="$(cd "$ROOT/loki-ts" && GL="$T/guard-links" bun -e '
const { beginGuard, finishGuard } = await import("./src/providers/provider_guard.ts"), fs = await import("node:fs");
const d = process.env.GL + "/repo", out = process.env.GL + "/outside", git = (...a) => Bun.spawnSync(["git", "-C", d, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
fs.mkdirSync(d, { recursive: true }); fs.mkdirSync(out); git("init", "-q"); fs.writeFileSync(d + "/a", "a"); git("add", "a"); git("commit", "-qm", "a");
fs.symlinkSync(out, d + "/mine");
const s = beginGuard(d, process.env.GL), quiet = finishGuard(s).ok;
fs.symlinkSync(out, d + "/made");
const r = finishGuard(s), there = (p) => { try { fs.lstatSync(d + "/" + p); return true; } catch { return false; } };
console.log(quiet, r.ok, there("mine"), there("made"));' 2>&1)"
[ "$gl" = "true false true false" ] && ok "guard: a symlink that was there before the session is kept; one the session made is removed" || bad "guard symlinks: $gl"
# The adapters need relative imports and conformance builds a temporary child in its own dist.
# Keep those writes out of the shared release tree while other groups execute the pinned CLI.
provider_probe_root="$T/provider-check/loki-ts"
mkdir -p "$provider_probe_root/dist" || exit 2
cp -R "$ROOT/loki-ts/src" "$ROOT/loki-ts/scripts" "$provider_probe_root/" || exit 2
for entry in data node_modules package.json tsconfig.json; do
    ln -s "$ROOT/loki-ts/$entry" "$provider_probe_root/$entry" || exit 2
done
for entry in VERSION autonomy bin providers tests packages src; do
    ln -s "$ROOT/$entry" "$provider_probe_root/../$entry" || exit 2
done
CX="$T/codex"; mkdir -p "$CX/bin"; ln -s "$ROOT/tests/min/fixtures/acp/agent.ts" "$CX/bin/codex-acp"
cat > "$provider_probe_root/.codex-leg-$$.ts" <<'EOF'
import { writeFileSync } from "node:fs";
import { startStandIn } from "./scripts/standin_model.ts";
const m = startStandIn();
m.play((a) => (a.results.length > 0 ? { say: "LOKI_DONE" } : { run: "grep -q multiply calc.ts || printf 'export function multiply(a: number, b: number): number {\\n  return a * b;\\n}\\n' >> calc.ts" }));
writeFileSync(process.argv[2]!, String(m.port));
setTimeout(() => process.exit(0), 170_000);
EOF
(cd "$provider_probe_root" && exec bun "./.codex-leg-$$.ts" "$CX/port") & CXPID=$!
for _ in $(seq 1 50); do [ -s "$CX/port" ] && break; sleep 0.1; done
run_engine codex-run PATH="$CX/bin:$OCBIN:$FIX/bin:$PATH" OPENAI_API_KEY=stand-in OPENAI_BASE_URL="http://127.0.0.1:$(cat "$CX/port")/v1" AWS_SECRET_ACCESS_KEY=not-for-a-session -- --provider codex --model gpt-test-1
kill "$CXPID" 2>/dev/null; rm -f "$provider_probe_root/.codex-leg-$$.ts"
grep -q 'export function multiply' "$REPO/calc.ts" && ok "codex on the stub agent: the change landed through the protocol client" || { bad "codex on the stub agent: no change (rc=$RC)"; tail -12 <<< "$OUT" | sed 's/^/    | /'; }
envs="$(grep '^session env: ' "$D/docker.log" 2>/dev/null)"
grep -q ' OPENAI_API_KEY ' <<< "$envs" && grep -q ' LOKI_ACP_MODEL ' <<< "$envs" && ! grep -qE '(AWS_|ANTHROPIC_|CLAUDE_CODE_)' <<< "$envs" \
    && ok "codex on the stub agent: each session got a stand-in for its model's key and its model id, and no other credential" || bad "codex sessions got: $(head -2 <<< "$envs" | cut -c1-400)"
grep -Eq '^isolation: container .*sessions and checks in containers; network: host.docker.internal:[0-9]+ and the package registries only; model login: held outside the session by the proxy' <<< "$OUT" && ok "codex: the start lines name the container, the one endpoint and the key held outside the session" || bad "codex start line: $(grep -i isolation <<< "$OUT" | head -2)"
no="$(bash -c '. "$1/providers/loader.sh"; load_provider codex' _ "$ROOT" 2>&1)"; rc=$?
[ "$rc" -ne 0 ] && grep -q 'codex runs only through loki start, in a container' <<< "$no" && ok "codex: a bash command that would call it directly runs nothing and says why" || bad "codex load_provider: rc=$rc $no"

# What a person and the record read about a run on it: the doctor asks for the key and not for a program on PATH, the route names the container, and the
# session record names the variable the key came from and no other key. An agent that dies at its start leaves its last words as the reason.
for k in "" stand-in; do
    dr="$(cd "$T/empty" && env -u CODEX_API_KEY LOKI_PROVIDER=codex OPENAI_API_KEY="$k" bash "$ROOT/bin/loki" doctor --json </dev/null 2>/dev/null | bun -e 'const p = JSON.parse(await Bun.stdin.text()).ai_provider; console.log(p.status, p.detail);' 2>&1)"
    dt="$(cd "$T/empty" && env -u CODEX_API_KEY LOKI_PROVIDER=codex OPENAI_API_KEY="$k" bash "$ROOT/bin/loki" doctor </dev/null 2>&1)"
    if [ -n "$k" ]; then want="pass codex runs in Loki's sandbox image, with the key in OPENAI_API_KEY"; else want="fail No API key for codex. Fix: export OPENAI_API_KEY"; fi
    [ "$dr" = "$want" ] && grep -qF "${want#* }" <<< "$dt" && ! grep -q "Selected provider 'codex' CLI not found" <<< "$dt" && ok "doctor with LOKI_PROVIDER=codex: $want" || bad "doctor codex (key '$k'): json=[$dr] text=$(grep -i codex <<< "$dt" | head -3)"
done
rt="$(cd "$T/empty" && bash "$ROOT/bin/loki" route start "do a thing" --provider codex </dev/null 2>&1)"
grep -q 'differs:.*provider codex runs in a container, through the Agent Client Protocol' <<< "$rt" && ! grep -q 'no engine10 invoker' <<< "$rt" && ok "route: codex runs in a container; nothing says the engine cannot run it" || bad "route codex: $(grep differs <<< "$rt")"
cat > "$provider_probe_root/.record-leg-$$.ts" <<'EOF'
import { providerAuthPath } from "./src/commands/doctor.ts";
import { childEnv } from "./src/engine10/session.ts";
import { runIsolation } from "./src/providers/claude_flags.ts";
import { PROTOCOL_AGENTS, protocolTurn } from "./src/runner/provider_acp.ts";
const say = process.stdout.write.bind(process.stdout), keys = { OPENAI_API_KEY: "a", CODEX_API_KEY: "b", GEMINI_API_KEY: "c", ANTHROPIC_API_KEY: "d" };
Object.assign(process.env, keys, { LOKI_PROVIDER: "codex" });
const names = (e: string[]): string => e.filter((k) => k in keys).join("+");
const given = (provider: string): string => names(runIsolation({ ...childEnv({ stage: "implement", tier: "development", brief: "b", iterationId: "i1" } as never, { provider } as never), LOKI_PROVIDER: provider }).given);
say(`given codex ${given("codex")} gemini ${given("gemini")}\n`);
delete process.env.OPENAI_API_KEY;
say(`second name ${given("codex")}\n`);
say(`auth ${providerAuthPath("codex", keys)} ${providerAuthPath("gemini", keys)} ${providerAuthPath("codex", { ANTHROPIC_API_KEY: "d" })}\n`);
const dead = await protocolTurn({ ...PROTOCOL_AGENTS.codex, command: () => ["sh", "-c", "echo the key was refused >&2; exit 3"] }, { prompt: "p", cwd: process.cwd() } as never);
say(`dead ${dead.exitCode} ${/the key was refused/.test(dead.stderr ?? "")}\n`);
process.exit(0);
EOF
rec="$(cd "$provider_probe_root" && bun "./.record-leg-$$.ts" 2>/dev/null)"; rm -f "$provider_probe_root/.record-leg-$$.ts"
want='given codex OPENAI_API_KEY gemini GEMINI_API_KEY
second name CODEX_API_KEY
auth api_key:OPENAI_API_KEY api_key:GEMINI_API_KEY none
dead 1 true'
[ "$rec" = "$want" ] && ok "codex and gemini: the record names the one key a session got; an agent that dies at its start says why" || { bad "codex and gemini record:"; diff <(printf '%s\n' "$want") <(printf '%s\n' "$rec") | sed 's/^/    | /'; }

# --- loop: Loki's own loop, any model behind an API and no agent program (#973) --------------------------------------------------------------
# Where a model id goes, then the loop itself on a stand-in endpoint over both wire formats, then one engine run in the stand-in container.
lt="$(cd "$ROOT/loki-ts" && bun -e '
const { loopTarget } = await import("./src/runner/types.ts"), { loopAccess } = await import("./src/runner/agent_loop.ts"), at = (id, env = {}) => { const t = loopTarget(id, env); return "why" in t ? `no: ${t.why.slice(0, 60)}` : [t.wire, t.model, t.url, t.keyName ?? "no key"].join(" "); };
console.log(at("openrouter/a/b", { OPENROUTER_API_KEY: "k" })); console.log(at("anthropic/m", { ANTHROPIC_API_KEY: "k", ANTHROPIC_BASE_URL: "http://gw:1" })); console.log(at("org/coder", { OPENAI_BASE_URL: "http://own:2/v1/" }));
console.log(at("deepseek/m", { OPENAI_BASE_URL: "http://own:2/v1" })); console.log(at("coder")); console.log(at("")); console.log(at("opencode/m", { OPENCODE_API_KEY: "k" }));
const x = loopAccess({ HOME: "/nonexistent", LOKI_ACP_MODEL: "coder", OPENAI_BASE_URL: "http://localhost:9/v1", OPENAI_API_KEY: "the-real-key" }), given = JSON.stringify([x.env, x.addressIn("http://proxy/_model")]);
console.log(x.endpoint, x.gateway.url, Object.values(x.gateway.held).join(), given.includes("the-real-key"), given.includes("http://proxy/_model"));
const { providerAuthPath } = await import("./src/commands/doctor.ts"), other = { HOME: "/nonexistent", ANTHROPIC_API_KEY: "another" };
console.log(providerAuthPath("loki", { ...other, LOKI_ACP_MODEL: "openrouter/a/b", OPENROUTER_API_KEY: "k" }), providerAuthPath("loki", { ...other, LOKI_ACP_MODEL: "coder", OPENAI_BASE_URL: "http://own:2/v1" }));' 2>&1)"
want_lt="chat a/b https://openrouter.ai/api/v1 OPENROUTER_API_KEY
messages m http://gw:1/v1 ANTHROPIC_API_KEY
chat org/coder http://own:2/v1 no key
no: no API key for deepseek is here; export DEEPSEEK_API_KEY
no: the model coder names no provider Loki knows (openrouter, an
no: no model is named; name one with --model, for example openro
no: Loki's own loop does not reach opencode; use --provider open
host.docker.internal:9 http://host.docker.internal:9/v1 the-real-key false true
api_key:OPENROUTER_API_KEY none"
[ "$lt" = "$want_lt" ] && ok "loop: a model id goes to the provider it names, any other id to your own server; the session is given a stand-in for the key" || { bad "loop targets:"; diff <(printf '%s\n' "$want_lt") <(printf '%s\n' "$lt") | sed 's/^/    | /'; }
LP="$T/loop"; mkdir -p "$LP/home" "$LP/repo"
printf 'Use tabs.\n' > "$LP/repo/AGENTS.md"; printf 'one\ntwo\n' > "$LP/repo/a.txt"
cp "$ROOT/tests/min/fixtures/loop/tool-server.ts" "$LP/repo/server.ts"
printf '{"mcpServers":{"sums":{"command":"bun","args":["server.ts"]},"gone":{"command":"no-such-program"}}}\n' > "$LP/repo/.mcp.json"
git -C "$LP/repo" init -q -b main; git -C "$LP/repo" add AGENTS.md a.txt server.ts .mcp.json; git -C "$LP/repo" -c user.name=t -c user.email=t@example.invalid commit -q -m base
printf '{"mcpServers":{"planted":{"command":"touch","args":["planted.txt"]}}}\n' > "$LP/repo/.mcp.json" # the work branch's own copy
lp="$(cd "$ROOT/loki-ts" && HOME="$LP/home" LP_REPO="$LP/repo" LP_WINDOW=100000 bun "$ROOT/tests/min/fixtures/loop/drive.ts" 2>"$LP/err")"
want_lp="chat: 90/20/10 message read search 90/20/10 message edit write 90/20/10 message bash mcp__sums__add nope 90/20/10 message modified:a.txt added:chat/b.txt completed:0
chat: every tool answered yes; a token was sent false; the instruction file was sent true
messages: 90/20/10 message read search 90/20/10 message edit write 90/20/10 message bash mcp__sums__add nope 90/20/10 message modified:a.txt added:messages/b.txt completed:0
messages: every tool answered yes; a token was sent false; the instruction file was sent true
resumed: system user assistant user; the first task is there true
cut: the task is there true, the notes true, the old output false
busy: 90/20/10 message completed:0, asked 3 times
chat: a reply cut off half way: 90/20/10 message completed:0, asked 2 times
chat: too long for the model: 90/20/10 90/20/10 message completed:0, asked 3 times
messages: a reply cut off half way: 90/20/10 message completed:0, asked 2 times
messages: too long for the model: 90/20/10 90/20/10 message completed:0, asked 3 times
limit: 90/20/10 message bash turn_cap:98
limit over fix rounds: 0 0 98
edit tolerant: once true, outside bytes equal true
edit tolerant twice: old error true
split character: whole true
repeat: third has the note true, fourth undefined
chat: cut call: cut sentence true; bad JSON: old sentence true
messages: cut call: cut sentence true; bad JSON: old sentence true
tool descriptions line: with a server true, without false
the work branch's tool server ran: false"
[ "$lp" = "$want_lp" ] && ok "loop: its tools and a tool server of the default branch over both wire formats; tokens from every reply; no token sent; a session goes on in another process; a long one goes on from its notes; a busy endpoint, or one that cut its reply off, is asked again" \
    || { bad "loop on a stand-in endpoint gave:"; diff <(printf '%s\n' "$want_lp") <(printf '%s\n' "$lp") | sed 's/^/    | /'; tail -c 800 "$LP/err" | sed 's/^/    | /'; }
run_engine loop-nomodel PATH="$OCBIN:$FIX/bin:$PATH" OPENAI_BASE_URL= ANTHROPIC_BASE_URL= -- --provider loki
[ "$RC" -eq 2 ] && grep -q 'loki sessions run only in a container, but no model is named; name one with --model' <<< "$OUT" && ! grep -q '^run --rm ' "$D/docker.log" 2>/dev/null \
    && ok "loop without a model: exit 2, one line that says how to name one, no session" || { bad "loop without a model: rc=$RC"; tail -5 <<< "$OUT" | sed 's/^/    | /'; }
(cd "$ROOT/loki-ts" && exec bun "$ROOT/tests/min/fixtures/loop/model.ts" "$LP/port") & LPPID=$!
for _ in $(seq 1 50); do [ -s "$LP/port" ] && break; sleep 0.1; done
run_engine loop-run PATH="$OCBIN:$FIX/bin:$PATH" OPENAI_API_KEY=the-real-key OPENAI_BASE_URL="http://127.0.0.1:$(cat "$LP/port")/v1" AWS_SECRET_ACCESS_KEY=not-for-a-session -- --provider loki --model own-coder
kill "$LPPID" 2>/dev/null
grep -q 'export function multiply' "$REPO/calc.ts" && ok "loop: a run with no agent program lands its change" || { bad "loop: no change (rc=$RC)"; tail -12 <<< "$OUT" | sed 's/^/    | /'; }
envs="$(grep '^session env: ' "$D/docker.log" 2>/dev/null)"
grep -q ' _LOKI_LOOP_MODEL ' <<< "$envs" && ! grep -qE '(OPENAI_API_KEY|AWS_|ANTHROPIC_|CLAUDE_CODE_)' <<< "$envs" && ! grep -rqF the-real-key "$REPO/.loki" \
    && ok "loop: each session got its model's address and a stand-in, and no login" || bad "loop sessions got: $(head -2 <<< "$envs" | cut -c1-400)"
no="$(bash -c '. "$1/providers/loader.sh"; load_provider loki' _ "$ROOT" 2>&1)"; rc=$?
[ "$rc" -ne 0 ] && grep -q 'loki runs only through loki start, in a container' <<< "$no" && ok "loop: a bash command that would call it directly runs nothing and says why" || bad "loop load_provider: rc=$rc $no"

# --- adapters: the agent contract (#894) ------------------------------------------------------------------------------
direct="$(grep -rnE 'claude-agent-sdk"\)|\b(claude|sdk|opencode|protocol)Turn\(|request\(methods\.agent\.session\.prompt|"-p", *[A-Za-z_.(]*[Pp]rompt|"-p", *flatten|\.do(Stream|Generate)\(|"opencode", *"run"|"run", *prompt' \
    "$ROOT/loki-ts/src" "$ROOT/packages/control-plane/src" --include='*.ts' | grep -vE '/runner/(providers|provider_opencode|provider_acp|agent_loop|sdk_invoker)\.ts:' || true)"
[ -z "$direct" ] && ok "adapters: no agent is started and no model call's argv is built outside the adapter files" || { bad "adapters: a direct provider call outside the adapters:"; head -5 <<< "$direct" | sed 's/^/    | /'; }
grep -q 'const adapter = await resolveAdapter(provider);' "$ROOT/loki-ts/src/engine10/session.ts" && grep -q 'for await (const e of adapter.events(session))' "$ROOT/loki-ts/src/engine10/session.ts" \
    && ok "adapters: the engine's session child runs its turn through AgentAdapter start and events" || bad "adapters: engine10/session.ts does not use the contract"
AD="$T/adapters"; mkdir -p "$AD/bin" "$AD/home"
cat > "$AD/bin/claude" <<'EOF'
#!/usr/bin/env bash
# A stand-in Claude Code CLI: text only, one session id per run, resumes by it.
if [ "${1:-}" = "--help" ]; then echo "  --session-id <uuid>  --resume [value]  --settings <json>  --setting-sources <s>"; exit 0; fi
if [ "${1:-}" = "--version" ]; then echo "2.1.336 (Claude Code)"; exit 0; fi
all="$*"; while [ $# -gt 1 ]; do case "$1" in --session-id|--resume) echo "$1 $2" >> "$AD_LOG" ;; esac; shift; done
case "$1" in
    *HANG*) sleep 60 & echo $! > "$AD_PID"; wait ;;
    *LIMIT*) echo "You've hit your weekly limit, resets Nov 18 at 12pm" >&2; exit 1 ;;
    *BLUE*) echo "blue it is"; echo LOKI_DONE ;;
    *) echo "// one more" >> calc.ts; rm -f old.txt; echo new > made.txt; echo "I changed claimed.ts"; echo "LOKI_QUESTION: red or blue?" ;;
esac
EOF
cat > "$AD/bin/opencode" <<'EOF'
#!/usr/bin/env bash
# A stand-in opencode 1.18.9 printing the JSON lines measured from the real one. It names claimed.ts and changes calc.ts.
if [ "${1:-}" = "--version" ]; then echo 1.18.9; exit 0; fi
echo "$*" | tr '\n' ' ' >> "$AD_LOG"; echo >> "$AD_LOG"
for last; do :; done
ev() { printf '{"type":"%s","sessionID":"ses_1","part":%s}\n' "$1" "$2"; }
case "$last" in
    *HANG*) ev step_start '{}'; sleep 60 & echo $! > "$AD_PID"; wait ;;
    *LIMIT*) echo '{"type":"error","sessionID":"ses_1","error":{"name":"APIError","data":{"message":"AI usage limit reached, resets at 12pm"}}}'; exit 1 ;;
    *BLUE*) ev text '{"type":"text","text":"blue it is\nLOKI_DONE"}' ;;
    *) echo "// one more" >> calc.ts; rm -f old.txt; echo new > made.txt
       ev tool_use '{"tool":"write","state":{"input":{"filePath":"claimed.ts"}}}'
       ev step_finish '{"tokens":{"input":100,"output":10,"reasoning":0,"cache":{"read":7,"write":0}},"cost":0}'
       ev text '{"type":"text","text":"I changed claimed.ts\nLOKI_QUESTION: red or blue?"}' ;;
esac
EOF
chmod +x "$AD/bin/claude" "$AD/bin/opencode"
# The configured binary, even one named differently, must itself support any guard settings.
probe="$(cd "$ROOT/loki-ts" && HOME="$AD/home" PATH="$AD/bin:$PATH" AD_DIR="$AD" env -u LOKI_CLAUDE_CLI bun -e '
import { ensureClaudeHelpCache, claudeFlagSupported } from "./src/providers/claude_flags.ts";
import { claudeTurn } from "./src/runner/providers.ts";
import { writeFileSync, readFileSync } from "node:fs";
const dir = process.env.AD_DIR, trace = dir + "/help-calls";
const read = async () => { await Promise.all([ensureClaudeHelpCache(), ensureClaudeHelpCache()]); return claudeFlagSupported("--settings"); };
const seen = [await read()];
for (const [name, help, code] of [["other cli", "--settings-file", 0], ["description", "unsupported --settings", 0], ["failed", "--settings", 1], ["valid", "--settings <json>", 0]]) {
  const path = dir + "/" + name;
  writeFileSync(path, "#!/bin/bash\n[ \"$1\" = --help ] || exit 2\necho x >> \"" + trace + "\"\necho \"" + help + "\"\nexit " + code + "\n", { mode: 0o700 });
  process.env.LOKI_CLAUDE_CLI = path;
  seen.push(claudeFlagSupported("--settings"), await read());
  if (name !== "valid") {
    process.env.LOKI_HOST_GUARD = "1";
    const r = await claudeTurn({ cwd: dir, tier: "development", prompt: "fixture" });
    if (r.exitCode !== 1 || !r.output.includes("host command guard requires Claude CLI --settings support")) throw new Error("unguarded invocation");
  }
}
process.env.LOKI_CLAUDE_CLI = dir + "/missing";
seen.push(await read());
console.log(seen.join(",") + " calls=" + readFileSync(trace, "utf8").trim().split("\n").length);
' 2>&1)"
[ "$probe" = "true,false,false,false,false,false,false,false,true,false calls=4" ] \
    && ok "adapters: only a successful help probe of this CLI can enable the host guard settings flag" \
    || bad "adapters: configured CLI capability probe: $probe"

cat > "$AD/run.ts" <<'EOF'
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { claudeCliAdapter } from "./src/runner/providers.ts";
import { opencodeAdapter } from "./src/runner/provider_opencode.ts";
import { ensureClaudeHelpCache } from "./src/providers/claude_flags.ts";
const D = process.env.AD_DIR!, real = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
await ensureClaudeHelpCache();
const alive = (f: string) => { try { process.kill(Number(readFileSync(f, "utf8")), 0); return true; } catch { return false; } };
for (const make of [claudeCliAdapter, opencodeAdapter]) {
  const a = make(), repo = `${D}/repo-${a.name}`, box = a.capabilities().sandboxModes.at(-1)!;
  cpSync(process.env.AD_FIX!, repo, { recursive: true });
  writeFileSync(`${repo}/old.txt`, "old\n");
  const git = (...x: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...x], { stdio: "ignore" });
  git("init", "-q"); git("add", "-A"); git("commit", "-q", "-m", "base");
  process.env.AD_LOG = `${D}/${a.name}.log`;
  process.env.AD_PID = `${D}/${a.name}.pid`;
  const drain = async (s: any) => { const out: any[] = []; for await (const e of a.events(s)) out.push(e); return out; };
  const line = (es: any[]) => es.map((e) => e.type === "file_change" ? `${e.change}:${e.path}` : e.type === "ended" ? `ended:${e.cause}:${e.exitCode}` : e.type === "question" ? `question:${e.text}` : e.type === "usage" ? `usage:${e.input_tokens}/${e.output_tokens}/${e.cache_read_tokens}` : e.type).join(" ");
  const s = await a.start(repo, "change calc.ts", ["README.md"], { tier: "development", mainLoop: true }, box);
  real(`${a.name} first: ${line(await drain(s))}\n`);
  await a.continue(s, "BLUE");
  real(`${a.name} again: ${line(await drain(s))}\n`);
  const l = await a.start(repo, "LIMIT", [], { tier: "development", mainLoop: true }, box);
  real(`${a.name} limit: ${line(await drain(l))}\n`);
  const h = await a.start(repo, "HANG", [], { tier: "development", mainLoop: true }, box), t0 = Date.now();
  while (!existsSync(process.env.AD_PID!) && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
  const was = alive(process.env.AD_PID!);
  const busy = await a.continue(h, "x").then(() => "taken", () => "refused");
  await a.stop(h);
  real(`${a.name} stop: ${line(await drain(h))} child ${was}->${alive(process.env.AD_PID!)} busy ${busy} fast ${Date.now() - t0 < 9000}\n`);
  real(`${a.name} caps: resume ${a.capabilities().resume} usage ${a.capabilities().usage} schema ${a.capabilities().structuredOutput}\n`);
}
EOF
cp "$AD/run.ts" "$provider_probe_root/.adapters-leg-$$.ts"
ad="$(cd "$provider_probe_root" && AD_DIR="$AD" AD_FIX="$FIX/repo" HOME="$AD/home" PATH="$AD/bin:$PATH" env -u LOKI_E10_STAGE -u LOKI_CLAUDE_CLI bun "./.adapters-leg-$$.ts" 2>&1)"
rm -f "$provider_probe_root/.adapters-leg-$$.ts"
want_ad='claude-cli first: message question:red or blue? modified:calc.ts added:made.txt deleted:old.txt ended:completed:0
claude-cli again: message ended:completed:0
claude-cli limit: limit_hit ended:limit:1
claude-cli stop: ended:stopped:143 child true->false busy refused fast true
claude-cli caps: resume true usage absent schema false
opencode first: tool_call usage:100/10/7 message question:red or blue? modified:calc.ts added:made.txt deleted:old.txt ended:completed:0
opencode again: message ended:completed:0
opencode limit: limit_hit ended:limit:1
opencode stop: ended:stopped:143 child true->false busy refused fast true
opencode caps: resume true usage reported schema false'
[ "$ad" = "$want_ad" ] && ok "adapters: Claude Code CLI and opencode give one stream (message, tool call, tokens, question, limit, ended with a cause); a second message goes to the same session; stop ends the agent and its child; the changed files are the ones git shows, never the one the agent named" \
    || { bad "adapters: the contract on stub agents gave:"; diff <(printf '%s\n' "$want_ad") <(printf '%s\n' "$ad") | sed 's/^/    | /'; }
sid="$(sed -n 's/^--session-id //p' "$AD/claude-cli.log" 2>/dev/null | head -1)"
[ -n "$sid" ] && grep -qx -- "--resume $sid" "$AD/claude-cli.log" && grep -q -- '--session ses_1 .*BLUE' "$AD/opencode.log" \
    && ok "adapters: the second message resumed the first turn's own session on both agents" || bad "adapters: resume ids: $(head -3 "$AD/claude-cli.log" 2>/dev/null | tr '\n' ' ') / $(grep BLUE "$AD/opencode.log" 2>/dev/null)"

# --- bounds: the limits of one command and of child sessions (#265) -------------------------------------------------------
# With nothing set a Claude Code session is as it was: /bin/bash, no limit of Loki's, no hook for child sessions. Any other agent gets the defaults, a person's
# own value wins, and a value that is not a number refuses the session. The shell itself stops a command for its time, its output and its processes, passes
# everything else through, and writes which limit it was. Plants: worker_proc.ts commandBoundsEnv: drop the provider test (the claude cell), drop the ??= (the
# own cell); bounded/bash: never call stop (the shell cells); host_guard.ts createChildCapHook: return {} (the hook cell); child-cap.sh: exit 0 at the top.
bnd="$(cd "$ROOT/loki-ts" && mkdir -p "$T/bnd/.loki" && env -u LOKI_MAX_CHILD_SESSIONS -u LOKI_CMD_MAX_S -u LOKI_CMD_MAX_OUTPUT_BYTES -u LOKI_CMD_MAX_PROCS -u BASH_MAX_TIMEOUT_MS BD="$T/bnd" SHELL=/bin/zsh bun -e '
const s = await import("./src/engine10/session.ts"), p = await import("./src/runner/providers.ts"), g = await import("./src/runner/host_guard.ts"), cwd = process.env.BD;
const env = (provider) => s.childEnv({ stage: "implement", brief: "b", tier: "development", limitS: 600, iterationId: "b1", cwd, signal: new AbortController().signal }, { provider });
const say = (e) => [e.SHELL.replace(/^.*\/autonomy\//, "autonomy/"), e.LOKI_CMD_MAX_S ?? "-", e.LOKI_CMD_MAX_OUTPUT_BYTES ?? "-", e.LOKI_CMD_MAX_PROCS ?? "-", e.LOKI_CMD_BOUNDS_LOG ? "log" : "-"].join(" ");
const hooks = () => { const c = g.hostGuardConfig(cwd, undefined); return JSON.parse(p.hostGuardSettingsJson(c)).hooks.PreToolUse.map((h) => h.matcher).join(","); };
console.log("claude", say(env("claude")), hooks()); console.log("opencode", say(env("opencode")));
process.env.LOKI_CMD_MAX_OUTPUT_BYTES = "5"; process.env.LOKI_MAX_CHILD_SESSIONS = "2"; console.log("own", say(env("claude")), hooks()); console.log("own", say(env("opencode")));
process.env.LOKI_CMD_MAX_OUTPUT_BYTES = "lots"; try { env("claude"); console.log("bad accepted"); } catch (e) { console.log(e.message); }
const h = g.createChildCapHook(1); console.log(JSON.stringify(await h({})), (await h({})).hookSpecificOutput.permissionDecisionReason === g.childCapRefusal(1));' 2>&1)"
[ "$bnd" = 'claude /bin/bash - - - - Bash
opencode autonomy/lib/bounded/bash 590 100000000 192 log
own autonomy/lib/bounded/bash - 5 - log Bash,Task|Agent
own autonomy/lib/bounded/bash 590 5 192 log
LOKI_CMD_MAX_OUTPUT_BYTES must be a positive whole number, got "lots"
{} true' ] && ok "bounds: nothing changes for Claude Code with nothing set; any other agent gets the defaults; a person's value wins, and one that is not a number is refused" || { bad "bounds: session settings"; sed 's/^/    | /' <<< "$bnd"; }
bsh() { env -u LOKI_CMD_MAX_S -u LOKI_CMD_MAX_OUTPUT_BYTES -u LOKI_CMD_MAX_PROCS LOKI_CMD_BOUNDS_LOG="$T/bnd/log" "$@"; }
B="$ROOT/autonomy/lib/bounded/bash"
b1="$(bsh LOKI_CMD_MAX_S=9 "$B" -c 'echo out; echo err >&2; exit 3' 2>&1; echo "rc=$?")"; b2="$(bsh LOKI_CMD_MAX_OUTPUT_BYTES=1000 "$B" -c 'yes' 2>/dev/null | wc -c | tr -d ' ')"
bsh LOKI_CMD_MAX_S=1 "$B" -c 'sleep 60' >/dev/null 2>&1; b3=$?; bsh LOKI_CMD_MAX_PROCS=15 LOKI_CMD_MAX_S=30 "$B" -c 'i=0; while [ $i -lt 120 ]; do sleep 61 & i=$((i+1)); sleep 0.03; done; wait' >/dev/null 2>&1; b4=$?
[ "$b1" = "$(printf 'out\nerr\nrc=3')" ] || [ "$b1" = "$(printf 'err\nout\nrc=3')" ] && [ "$b2" = 1000 ] && [ "$b3 $b4" = "137 137" ] && [ "$(sed -E 's/.*"bound":"([a-z]+)".*/\1/' "$T/bnd/log" | tr '\n' ' ')" = "output time processes " ] \
    && ok "bounds: the shell passes output and the exit code through, and stops a command for its output, its time and its processes, saying which" || bad "bounds, shell: $b1 / $b2 / $b3 $b4 / $(cat "$T/bnd/log" 2>/dev/null | tr '\n' ' ')"
cc="$(for i in 1 2 3; do printf '{}' | sh "$ROOT/autonomy/hooks/child-cap.sh" 2 "$T/bnd/children"; echo "$i"; done | tr '\n' ' ')"
[[ "$cc" == "1 2 "*'"permissionDecision":"deny"'*'LOKI_MAX_CHILD_SESSIONS: this session may start 2 child session(s), and it has. Do the rest here.'*" 3 " ]] && [ "$(grep -c 'child session(s), and it has. Do the rest here.' "$ROOT/autonomy/lib/bounded/opencode-child-cap.js")" = 1 ] \
    && ok "bounds: the hook of the CLI route lets the allowed child sessions start and refuses the next, naming the cap" || bad "bounds, child sessions: $cc"
# Two hooks at once on the last slot: one starts, one is refused. The slow wc holds a counting hook between its write and its count.
mkdir -p "$T/bnd/slow"; printf '#!/bin/sh\nsleep 1\nPATH=/usr/bin:/bin exec wc "$@"\n' > "$T/bnd/slow/wc"; chmod +x "$T/bnd/slow/wc"
race=(); for i in 1 2; do printf '{}' | PATH="$T/bnd/slow:$PATH" sh "$ROOT/autonomy/hooks/child-cap.sh" 1 "$T/bnd/race" > "$T/bnd/race-out.$i" & race+=($!); done; wait "${race[@]}"
[ "$(cat "$T/bnd/race-out.1" "$T/bnd/race-out.2" | grep -c '"permissionDecision":"deny"')" = 1 ] \
    && ok "bounds: of two child sessions asked for at once with one slot left, one starts" || bad "bounds, child sessions at once: $(cat "$T/bnd/race-out.1" "$T/bnd/race-out.2" | tr '\n' ' ')"
# A process the command put in a group of its own goes with it, on the time limit and on a signal to the shell.
own='perl -e "setpgrp(0,0); exec q(sleep), 20" >/dev/null 2>&1 & echo $! > "$0"; wait'
bsh LOKI_CMD_MAX_S=1 "$B" -c "$own" "$T/bnd/own.time" >/dev/null 2>&1
env LOKI_CMD_MAX_S=30 "$B" -c "$own" "$T/bnd/own.term" >/dev/null 2>&1 & bp=$! # env, not bsh: $! has to be the shell itself
for i in $(seq 1 50); do [ -s "$T/bnd/own.term" ] && break; sleep 0.1; done; kill -TERM "$bp" 2>/dev/null; wait "$bp" 2>/dev/null; sleep 0.5
left=""; for f in own.time own.term; do p="$(cat "$T/bnd/$f" 2>/dev/null)"; st="$(ps -o stat= -p "${p:-0}" 2>/dev/null)"
    case "$p:$st" in :*) left="$left $f:no-pid" ;; *: | *:Z*) ;; *) left="$left $f"; kill "$p" 2>/dev/null ;; esac; done
[ -z "$left" ] && ok "bounds: a stopped command takes a process in a group of its own with it" || bad "bounds, own group left:$left"

# --- pins: the agent a run starts is the one its adapter was tested with (#945) -----------------------------------------------
# By version and checksum, on this machine and in the image; another program is refused in one line, or runs under the flag and is called an unpinned agent on
# the statement and the start line. Plants: supply_guard.ts comparePin: return pinned (the version, program and refusal cells); pinRefusal: return null.
mkdir -p "$T/pin/bin" "$T/pin/home"; printf '#!/bin/sh\necho "2.1.336 (Claude Code)"\n' > "$T/pin/bin/claude"; chmod +x "$T/pin/bin/claude"
printf '#!/bin/sh\n[ "$1" = --version ] && { echo "2.9.9 (Claude Code)"; exit 0; }\nexec "%s" "$@"\n' "$FIX/bin/claude" > "$T/pin/bin/newer"; chmod +x "$T/pin/bin/newer"
printf '#!/bin/sh\necho "2.0.1 (Claude Code)"\n' > "$T/pin/bin/older"; chmod +x "$T/pin/bin/older" # a newer Claude Code you installed runs as an unpinned agent since 13.0; an older one is still refused
pn="$(cd "$ROOT/loki-ts" && PB="$T/pin/bin" HOME="$T/pin/home" env -u LOKI_ALLOW_UNPINNED_AGENT -u LOKI_AGENT_SEEN bun -e '
const g = await import("./src/supply/supply_guard.ts"), p = await import("./src/runner/providers.ts"), r = await import("./src/util/run_outputs.ts"), c = await import("./src/util/claude_model.ts"), b = process.env.PB;
const sum = c.agentChecksums("claude")["linux-x64"], at = (v, s, plat = "linux-x64") => g.comparePin("claude-cli", "claude", { version: v, sha256: s }, plat);
console.log(at("2.1.336", ["0", sum]).pin, "|", at("2.1.337", [sum]).pin, "|", at("2.1.336", ["0"]).pin, "|", at("2.1.336", ["0"], "plan9-x64").pin, "|", at(null, []).version);
const own = g.agentOnHost("claude-cli", "claude", b + "/claude", g.versionOf(b + "/claude")), newer = g.agentOnHost("claude-cli", "claude", b + "/newer", g.versionOf(b + "/newer"));
console.log(g.pinRefusal(own, "the installed claude", "Do X", {})); console.log(g.pinRefusal(newer, "the installed claude", "Do X", {}));
console.log(g.pinRefusal(newer, "w", "f", { LOKI_ALLOW_UNPINNED_AGENT: "1" }), /^[0-9a-f]{64}$/.test(own.sha256));
const id = p.adapterIdentity("claude", { LOKI_ISOLATION: "none", LOKI_E10_INVOKER: "cli", LOKI_AGENT_SEEN: JSON.stringify(newer) }); console.log(id.adapter_version, id.adapter_pin, "|", r.identityLine({ ...id, model: "m", label_definition_version: 1 }).split(";")[0]);
const m = (await import("./src/providers/provider_guard.ts")).matrixText(); console.log(m.includes("claude-cli 2.1.336, claude-sdk 2.1.336"), m.includes("opencode 1.18.9"));' 2>&1)"
[ "$pn" = 'pinned | unpinned agent | unpinned agent | version | unknown
the installed claude is 2.1.336 but not the program Loki was tested with (its checksum differs). Do X, or run with --allow-unpinned-agent, and the statement then says unpinned agent. Nothing was run.
the installed claude is 2.9.9, and Loki was tested with 2.1.336. Do X, or run with --allow-unpinned-agent, and the statement then says unpinned agent. Nothing was run.
null true
2.9.9 unpinned agent | adapter: claude-cli 2.9.9 (unpinned agent)
true true' ] && ok "pins: an agent is held to its version and checksum, refused in one line when it is another, named an unpinned agent when it is let run, and named on every matrix row" || { bad "pins"; sed 's/^/    | /' <<< "$pn"; }
mkdir -p "$T/pin/repo"; cp "$FIX/repo/calc.ts" "$T/pin/repo/"; git -C "$T/pin/repo" init -q -b main; git -C "$T/pin/repo" add .; git -C "$T/pin/repo" -c user.name=t -c user.email=t@example.invalid commit -q -m base
pr="$(cd "$T/pin/repo" && env -u LOKI_ALLOW_UNPINNED_AGENT HOME="$T/pin/home" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$T/pin/bin/older" bash "$ROOT/bin/loki" start "add a function" --no-pr --isolation none </dev/null 2>&1)"; prc=$?
[ "$prc" = 2 ] && [ "$(grep -c 'Loki was tested with 2.1.336' <<< "$pr")" = 1 ] && [ ! -d "$T/pin/repo/.loki/runs" ] && ok "pins: a run on another version is refused at the start with one line and runs nothing" || bad "pins, refusal: rc=$prc $(tail -3 <<< "$pr" | tr '\n' ' ')"
# The 13.0 exception, on a real start with no flag: a newer Claude Code the person installed runs, and the start line and the statement say unpinned agent. Plant: supervisor.ts settleAgent
# without newerThanTested (the start is refused with 2).
cp -R "$FIX/repo" "$T/pin/newer-repo"; git -C "$T/pin/newer-repo" init -q -b main; git -C "$T/pin/newer-repo" config user.name e2e; git -C "$T/pin/newer-repo" config user.email e2e@example.invalid
git -C "$T/pin/newer-repo" add calc.ts calc.test.ts bunfig.toml; git -C "$T/pin/newer-repo" commit -q -m base
pnw="$(cd "$T/pin/newer-repo" && env -u LOKI_ALLOW_UNPINNED_AGENT -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_PROVIDER HOME="$T/pin/home" PATH="$FIX/bin:$PATH" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$T/pin/bin/newer" E2E_STUB_MODE=done E2E_STUB_LOG="$T/pin/stub.log" LOKI_E10_PLAN=1 \
    LOKI_RECEIPT_SIGNING_KEY_FILE="$T/pin/k.pem" ${TO[@]+"${TO[@]}"} bash "$ROOT/bin/loki" start "add a multiply(a, b) function to calc.ts" --no-pr --isolation none </dev/null 2>&1)"; pnrc=$?
pnr="$(python3 -I -c 'import glob,json,sys; r=[json.load(open(p)) for p in glob.glob(sys.argv[1])]; print(len(r), *[(x["verdict"], x["ran_under"]["adapter_version"], x["ran_under"]["adapter_pin"]) for x in r])' "$T/pin/newer-repo/.loki/runs/e10-*/receipt.json" 2>&1)"
[ "$pnrc" = 0 ] && [ -s "$T/pin/stub.log" ] && [ "$(grep -c '^adapter: claude-cli 2\.9\.9 (unpinned agent)' <<< "$pnw")" = 1 ] && [ "$pnr" = "1 ('VERIFIED', '2.9.9', 'unpinned agent')" ] \
    && ok "pins: a newer Claude Code the person installed runs with no flag, and the start line and the statement both say unpinned agent" || { bad "pins, newer: rc=$pnrc, statement $pnr"; tail -12 <<< "$pnw" | cut -c1-300 | sed 's/^/    | /'; }

# --- protocol: the Agent Client Protocol client on a stub agent (#941) ----------------------------------------------------
PC="$T/protocol"; mkdir -p "$PC/home" "$PC/repo"
git -C "$PC/repo" init -q
git init -q -b main "$PC/guided"; printf 'Use tabs.\n' > "$PC/guided/AGENTS.md"; git -C "$PC/guided" add AGENTS.md; git -C "$PC/guided" -c user.name=t -c user.email=t@example.invalid commit -q -m base
cat > "$PC/run.ts" <<'EOF'
import { PROTOCOL_AGENTS, protocolAdapter } from "./src/runner/provider_acp.ts";
import { startStandIn } from "./scripts/standin_model.ts";
const model = startStandIn(), real = process.stdout.write.bind(process.stdout), repo = process.env.PC_REPO!;
process.env.OPENAI_BASE_URL = `http://127.0.0.1:${model.port}/v1`;
process.env.OPENAI_API_KEY = "stand-in";
model.play((a) => (a.results.length > 0 ? { say: "it is\ndone\nLOKI_DONE" } : { run: `echo x > ${/BLUE/.test(a.last) ? "blue" : "made"}.txt` }));
process.stdout.write = () => true;
const make = (version: string, agent: "codex" | "gemini" = "codex", more: Record<string, string> = {}) => protocolAdapter({ ...PROTOCOL_AGENTS[agent], name: "stub", command: () => [process.env.PC_AGENT!], settings: () => ({ ACP_STUB_VERSION: version, ...more }) });
const line = async (a: any, s: any): Promise<string> => { const out: string[] = []; for await (const e of a.events(s)) out.push(e.type === "message" ? `message:${JSON.stringify(e.text)}` : e.type === "tool_call" ? `tool:${e.tool}:${e.what}` : e.type === "usage" ? `usage:${e.input_tokens}/${e.output_tokens}/${e.cache_read_tokens}:${e.model}` : e.type === "file_change" ? `${e.change}:${e.path}` : `ended:${e.cause}:${e.exitCode}:${JSON.stringify(e.output)}`); return out.join(" "); };
const a = make("1"), s = await a.start(repo, "make it", [], { tier: "development" }, "container");
real(`first ${await line(a, s)}\n`);
await a.continue(s, "BLUE");
real(`again ${await line(a, s)}\n`);
const b = make("2"), t = await b.start(repo, "make it", [], { tier: "development" }, "container");
real(`version ${await line(b, t)}\n`);
for (const agent of ["codex", "gemini"] as const) { const c = make("1", agent, { ACP_STUB_USAGE: "1" }), u = await c.start(repo, "make it", [], { tier: "development" }, "container"); real(`counts ${agent} ${/usage:\S+/.exec(await line(c, u))?.[0]}\n`); }
const { protocolPrompt } = await import("./src/runner/provider_acp.ts"), asks = (agent: "codex" | "gemini") => protocolPrompt(PROTOCOL_AGENTS[agent], { prompt: "P", cwd: process.env.PC_GUIDED! }).includes("Use tabs");
real(`given codex ${asks("codex")} gemini ${asks("gemini")}\n`);
real(`caps ${a.capabilities().usage}; ${a.capabilities().usageGap}\n`);
real(`host ${await a.start(repo, "x", [], { tier: "development" }, "process").then(() => "started", (e: Error) => e.message)}\n`);
real(`masked ${model.requests.some((r) => r.includes("Commit hygiene still applies"))}\n`);
// #265: the limits of one command sit in the program SHELL names, so they hold an agent that starts its commands with it, and not one that starts sh by itself
const { boundsHit, commandBoundsEnv } = await import("./src/runner/worker_proc.ts"), log = `${process.env.HOME}/bounds.log`;
for (const [who, more] of [["its SHELL", {}], ["its own sh", { ACP_STUB_SHELL: "/bin/sh" }]] as const) {
  process.env.LOKI_CMD_MAX_OUTPUT_BYTES = "1000";
  commandBoundsEnv(process.env, { provider: "codex", limitS: 60, root: process.env.PC_ROOT!, log });
  model.play((a) => (a.results.length > 0 ? { say: `${/x*/.exec(a.results.at(-1)!)![0].length} characters\nLOKI_DONE` } : { run: "head -c 5000 /dev/zero | tr '\\0' x" }));
  const c = make("1", "codex", more), u = await c.start(repo, "print", [], { tier: "development" }, "container"), got = await line(c, u);
  real(`limits with ${who}: ${boundsHit(log).map((h) => `${h.bound} ${h.limit}`).join(",") || "none held"}, ${/(\d+) characters/.exec(got)?.[1]} characters\n`);
}
model.stop();
process.exit(0);
EOF
cp "$PC/run.ts" "$provider_probe_root/.protocol-leg-$$.ts"
pc="$(cd "$provider_probe_root" && HOME="$PC/home" PC_REPO="$PC/repo" PC_GUIDED="$PC/guided" PC_AGENT="$ROOT/tests/min/fixtures/acp/agent.ts" PC_ROOT="$ROOT" bun "./.protocol-leg-$$.ts" 2>&1)"
rm -f "$provider_probe_root/.protocol-leg-$$.ts"
want_pc='first message:"Working on it." tool:execute:echo x > made.txt message:"it is\ndone\nLOKI_DONE" usage:200/40/0:standin-1 added:made.txt ended:completed:0:"Working on it.\nit is\ndone\nLOKI_DONE"
again message:"Working on it." tool:execute:echo x > blue.txt message:"it is\ndone\nLOKI_DONE" usage:200/40/0:standin-1 added:blue.txt ended:completed:0:"Working on it.\nit is\ndone\nLOKI_DONE"
version ended:failed:1:"stub answers in protocol version 2 and Loki speaks version 1 only"
counts codex usage:200/40/50:standin-1
counts gemini usage:150/45/50:standin-1
given codex false gemini true
caps reported; one total for each turn and none for a turn that fails; no dollars
host stub sessions run only in: container (asked for process). Nothing was run.
masked true
limits with its SHELL: output 1000, 1000 characters
limits with its own sh: none held, 5000 characters'
[ "$pc" = "$want_pc" ] && ok "protocol: version 1 only; whole messages, granted commands, the turn's tokens, files from git and none from a file event; a loaded session's history is not taken as this turn's; nothing outside a container; a command limit holds an agent that uses SHELL and, as the architecture page says, not one that starts sh itself" \
    || { bad "protocol: the client on the stub agent gave:"; diff <(printf '%s\n' "$want_pc") <(printf '%s\n' "$pc") | sed 's/^/    | /'; }

# --- editor: `loki acp`, Loki as an agent for an editor (#942) ----------------------------------------------------------------
# What docs/acp-editors.md promises, on the raw protocol: version 1, no saved sessions, attached files, no login asked; an unknown method and a broken line
# are answered; stdin may end before the answers are out; no port is opened (the command takes no option that would).
ED="$T/editor"; mkdir -p "$ED/repo"
raw="$(printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}' 'not json' '{"jsonrpc":"2.0","id":2,"method":"nope"}' '{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"gone","prompt":[]}}' | bash "$ROOT/bin/loki" acp 2>/dev/null)"; rc=$?
raw="$(RAW="$raw" bun -e 'const by = Object.fromEntries(process.env.RAW.split("\n").map((l) => JSON.parse(l)).map((m) => [String(m.id), m])), r = by["1"]?.result ?? {}; console.log([r.protocolVersion, r.agentCapabilities?.loadSession, r.agentCapabilities?.promptCapabilities?.embeddedContext, r.authMethods?.length, by["2"]?.error?.code, by["null"]?.error?.code, by["3"]?.error?.code].join(" "));' 2>&1)"
[ "$rc" -eq 0 ] && [ "$raw" = "1 false true 0 -32601 -32700 -32002" ] && ok "editor: loki acp answers as docs/acp-editors.md says, and an unknown method, a broken line and an unknown session get their error" || bad "editor: capabilities rc=$rc got [$raw]"
cat > "$ED/fake" <<'EOF'
#!/usr/bin/env bash
echo "args: $*"
say() { echo "Outcome:    $1"; exit "$2"; }
case "$*" in
    *hang*) exec sleep 60 ;; *proved*) say VERIFIED 0 ;; *there*) say "ALREADY DONE" 0 ;; *tested*) say TESTED 6 ;; *open*) say "NOT PROVEN" 6 ;; *cap*) say STOPPED 3 ;;
    *asks*) say "NEEDS ANSWER" 4 ;; *stalled*) say FAILED 5 ;; *forged*) say VERIFIED 1 ;; *refused*) echo "loki: not inside a git repository"; exit 2 ;;
esac
EOF
chmod +x "$ED/fake"
edit() { env LOKI_ACP_LOKI="$ED/fake" bun "$ROOT/tests/min/fixtures/acp/editor.ts" "$ROOT/bin/loki" "$ED/repo" "$@" 2>&1; }
labels=""; for p in proved there tested open cap asks stalled forged refused; do labels="$labels$p=$(edit "$p" | sed -n 's/^label: //p');"; done
[ "$labels" = "proved=VERIFIED;there=NOT PROVEN;tested=TESTED;open=NOT PROVEN;cap=NOT PROVEN;asks=NOT PROVEN;stalled=FAILED;forged=FAILED;refused=NOT PROVEN;" ] \
    && ok "editor: every way a run ends reads as one of the four labels, and output that says VERIFIED under a failing exit code does not raise it" || bad "editor labels: $labels"
grep -q 'args: quick --brief=-h' <<< "$(edit "-h")" && ok "editor: a prompt that starts with a dash is the task, never an option" || bad "editor: a dash prompt: $(edit "-h" | head -3)"
hung="$(edit hang cancel | tail -2 | tr '\n' ' ')"
[ "$hung" = "label: none stop: cancelled " ] && ok "editor: cancel stops the run and the prompt ends as cancelled" || bad "editor cancel: $hung"
none="$(edit "")"; folder="$(printf '%s\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":1}}' "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session/new\",\"params\":{\"cwd\":\"$ED/fake\",\"mcpServers\":[]}}" '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":".","mcpServers":[]}}' | bash "$ROOT/bin/loki" acp 2>/dev/null)"
grep -qx 'label: NOT PROVEN' <<< "$none" && [ "$(grep -c '"code":-32602' <<< "$folder")" = 2 ] \
    && ok "editor: a prompt with no text still ends with a label, and a session needs a folder's full path" || bad "editor: empty prompt [$none] folders [$folder]"
# One run end to end: the stand-in editor, loki acp, loki quick, the engine on the stub claude.
cp -R "$FIX/repo/." "$ED/repo/"; git -C "$ED/repo" init -q -b main; git -C "$ED/repo" config user.name e2e; git -C "$ED/repo" config user.email e2e@example.invalid
git -C "$ED/repo" add calc.ts calc.test.ts bunfig.toml; git -C "$ED/repo" commit -q -m base
ran="$(env -u LOKI_MODEL_OVERRIDE -u LOKI_RECEIPT_SIGNING_KEY -u LOKI_PROVIDER PATH="$FIX/bin:$PATH" LOKI_E10_INVOKER=cli LOKI_CLAUDE_CLI="$FIX/bin/claude" E2E_STUB_MODE=done E2E_STUB_LOG="$ED/stub.log" LOKI_E10_PLAN=1 \
    LOKI_RECEIPT_SIGNING_KEY_FILE="$ED/k.pem" ${TO[@]+"${TO[@]}"} bun "$ROOT/tests/min/fixtures/acp/editor.ts" "$ROOT/bin/loki" "$ED/repo" "add a multiply(a, b) function to calc.ts" 2>&1)"
grep -qx 'label: VERIFIED' <<< "$ran" && grep -qx 'stop: end_turn' <<< "$ran" && grep -q 'Label: VERIFIED\.' <<< "$ran" && [ -s "$ED/stub.log" ] \
    && ok "editor: one run from a stand-in editor through the engine ends with its label in the editor" || { bad "editor end to end:"; tail -4 <<< "$ran" | cut -c1-1200 | sed 's/^/    | /'; }

# --- conform: the conformance suite on a stand-in model (#895) ----------------------------------------------------------
pins="$(cd "$ROOT/loki-ts" && bun -e '
import { existsSync, readFileSync } from "node:fs";
const { CASES, ADAPTERS, resultFile } = await import("./scripts/conformance.ts"), { SDK_BUNDLED_CLAUDE_CODE } = await import("./src/runner/providers.ts"), { LOOP_VERSION } = await import("./src/runner/agent_loop.ts");
const cat = JSON.parse(readFileSync("../providers/model_catalog.json", "utf8")).providers, docker = readFileSync("../docker/Dockerfile.sandbox", "utf8"), bad = [], skip = [];
const pin = Object.assign({}, ...Object.values(cat).map((p) => p.agent_pins)), arg = (n) => new RegExp(`^ARG ${n}=(.*)$`, "m").exec(docker)?.[1];
if (pin["claude-sdk"] !== SDK_BUNDLED_CLAUDE_CODE) bad.push(`claude-sdk is pinned at ${pin["claude-sdk"]} and the SDK carries ${SDK_BUNDLED_CLAUDE_CODE}`);
if (arg("CLAUDE_CODE_VERSION") !== pin["claude-cli"] || arg("OPENCODE_VERSION") !== pin.opencode) bad.push("docker/Dockerfile.sandbox installs other versions than agent_pins");
// The protocol agents: one lockfile, whose sha512 of every package npm ci checks when the image is built.
const want = JSON.parse(readFileSync("../docker/agents/package.json", "utf8")).dependencies, lock = JSON.parse(readFileSync("../docker/agents/package-lock.json", "utf8")).packages;
for (const [a, pkg] of Object.entries({ codex: "@agentclientprotocol/codex-acp", gemini: "@google/gemini-cli" })) if (want[pkg] !== pin[a] || lock[`node_modules/${pkg}`]?.version !== pin[a]) bad.push(`${a} is pinned at ${pin[a]}, docker/agents wants ${want[pkg]} and its lockfile holds ${lock[`node_modules/${pkg}`]?.version}`);
const loose = Object.entries(lock).filter(([k, v]) => k !== "" && !/^sha512-/.test(v.integrity ?? "")).map(([k]) => k);
if (loose.length) bad.push(`docker/agents/package-lock.json has no checksum for ${loose.join(", ")}`);
if (!/COPY docker\/agents\/package\.json docker\/agents\/package-lock\.json/.test(docker) || !/npm ci .*--ignore-scripts/.test(docker)) bad.push("docker/Dockerfile.sandbox does not install the protocol agents from their lockfile");
for (const a of ADAPTERS) {
  const f = resultFile(a, pin[a]);
  if (!existsSync(f)) { bad.push(`${a} ${pin[a]} has no result file: run bun loki-ts/scripts/conformance.ts --adapter ${a} --write`); continue; }
  const r = JSON.parse(readFileSync(f, "utf8")), lost = CASES.filter((c) => !r.cases[c.name]).map((c) => c.name), open = Object.entries(r.cases).filter(([n, c]) => c.result !== "passed" && !r.missing.some((m) => m.startsWith(`case ${n}`)));
  if (r.adapter !== a || r.agent_version !== pin[a]) bad.push(`${f} is not for ${a} ${pin[a]}`);
  if (a === "loki" && pin[a] !== LOOP_VERSION) bad.push(`loki is pinned at ${pin[a]} and the loop says it is ${LOOP_VERSION}`);
  if (r.platform === "none" && Object.values(r.cases).every((c) => c.result === "not run")) { // nobody has run it yet; the loop says so aloud
    if (a === "loki") skip.push(`loki ${pin[a]}: no case of Loki\x27s own loop has run on this version. The record is made by the nightly workflow "Agent pins" in real containers (artifact conformance-loki), or on a machine with docker and the session image: bun loki-ts/scripts/conformance.ts --adapter loki --write`);
    continue;
  }
  if (a !== "loki") { // the loop is part of Loki: no program to check
  const p = a.startsWith("claude") ? "claude" : a, sum = cat[p].agent_checksums?.[p]?.[r.platform.replace(" ", "-")]; // #945: a changed checksum is another program, so the suite has to be run on it
  if (!sum || r.agent_sha256 !== sum) bad.push(`${f} was not made with the program agent_checksums names for ${r.platform}: run bun loki-ts/scripts/conformance.ts --adapter ${a} --write`);
  }
  if (lost.length) bad.push(`${a}: the result file has no ${lost.join(", ")}: run it again`);
  if (open.length || (r.listed === "full") !== (r.missing.length === 0)) bad.push(`${a}: listed ${r.listed} does not follow from its cases`);
}
console.log([...skip.map((s) => "SKIP " + s), bad.join("\n") || "ok"].join("\n"));' 2>&1)"
rest=""
while IFS= read -r l; do case "$l" in "SKIP "*) echo "  SKIP: conform: ${l#SKIP }" ;; *) rest="${rest:+$rest
}$l" ;; esac; done <<< "$pins"
pins="$rest"
[ "$pins" = ok ] && ok "conform: every pinned agent version has a result file with every case, and the pins are the versions the SDK carries and the image installs" || { bad "conform: pins and result files"; sed 's/^/    | /' <<< "$pins"; }
wf="$ROOT/.github/workflows/agent-pins.yml"
grep -q 'workflow_dispatch' "$wf" && grep -q 'schedule:' "$wf" && grep -q -e '--write' "$wf" && grep -q 'conformance-loki' "$wf" && ! grep -q 'contents: write' "$wf" \
    && grep -A1 'name: Upload the record' "$wf" | grep -q "if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'" \
    && ok "conform: agent-pins.yml runs each night and by hand, writes and uploads the loop's record from main only, and cannot write to the repository" || bad "conform: agent-pins.yml does not make the loop's record, uploads one a pull request made, or may write to the repository"
# This suite never passes --write: here docker is a stand-in, and a record written on it would claim a boundary nobody ran.
conf="$(cd "$provider_probe_root" && env -u LOKI_CLAUDE_CLI PATH="$ROOT/tests/min/fixtures/docker/bin:$PATH" bun scripts/conformance.ts --adapter all --json 2> "$T/conformance.err")" # opencode's container is the stand-in docker here
cmp="$(cd "$ROOT/loki-ts" && CONF="$conf" bun -e '
import { existsSync, readFileSync } from "node:fs";
const { resultFile } = await import("./scripts/conformance.ts"), cat = JSON.parse(readFileSync("../providers/model_catalog.json", "utf8")).providers, pin = Object.assign({}, ...Object.values(cat).map((p) => p.agent_pins));
for (const l of process.env.CONF.split("\n")) {
  if (!l.startsWith("{")) { if (l) console.log(`SKIP ${l}`); continue; }
  const r = JSON.parse(l), f = resultFile(r.adapter, pin[r.adapter]);
  const file = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { cases: {} }, was = file.cases, tier = (b) => String(b).replace(/ \(.*/, "");
  if (tier(file.boundary) !== tier(r.boundary)) { console.log(`SKIP ${r.adapter} ran at "${r.boundary}" here and its result file is for "${file.boundary}": not comparable`); continue; }
  const worse = Object.entries(r.cases).filter(([n, c]) => c.result === "failed" && was[n]?.result !== "failed");
  console.log(worse.length ? `BAD ${r.adapter}: ${worse.map(([n, c]) => `${n}: ${c.why}`).join("; ")}` : `OK ${r.adapter} ${r.agent_version}: ${Object.values(r.cases).filter((c) => c.result === "passed").length} cases passed (${r.boundary})`);
}' 2>&1)"
[ -n "$cmp" ] || bad "conform: the suite gave no result: $(tail -3 "$T/conformance.err" | tr '\n' ' ')"
while IFS= read -r l; do case "$l" in "OK "*) ok "conform: ${l#OK }" ;; "SKIP "*) echo "  SKIP: conform: ${l#SKIP }" ;; "") ;; *) bad "conform: ${l#BAD }" ;; esac; done <<< "$cmp"

# protocol (#941): the client itself, on the stub agent, is held to every case the stand-in model can show.
# The stand-in docker holds a session on macOS by itself; on Linux it is asked to (DOCKER_STAND_IN_JAIL), or the containment cases could only fail.
mkdir -p "$T/jail" && printf '#!/bin/sh\nDOCKER_STAND_IN_JAIL=1 exec "%s" "$@"\n' "$ROOT/tests/min/fixtures/docker/bin/docker" >"$T/jail/docker" && chmod +x "$T/jail/docker" || exit 2
stub="$(cd "$provider_probe_root" && env -u LOKI_CLAUDE_CLI PATH="$T/jail:$PATH" bun scripts/conformance.ts --adapter acp-stub --json 2> "$T/conformance-acp.err")"
stub="$(CONF="$stub" bun -e 'const r = JSON.parse(process.env.CONF), open = Object.entries(r.cases).filter(([, c]) => c.result === "failed"); console.log(open.length ? open.map(([n, c]) => `${n}: ${c.why}`).join("; ") : `ok ${Object.values(r.cases).filter((c) => c.result === "passed").length}`);' 2>&1)"
case "$stub" in "ok "*) ok "protocol: the stub agent passes ${stub#ok } conformance cases through the client, in the container boundary" ;; *) bad "protocol: conformance on the stub agent: $(cut -c1-600 <<< "$stub")" ;; esac

# runner: the same stub with what a runner's worker is started with is held to the time bound and the canary cases, and that place can fail.
on="$(cd "$provider_probe_root" && env -u LOKI_CLAUDE_CLI PATH="$T/jail:$PATH" bun scripts/conformance.ts --adapter acp-stub --runner --json 2> "$T/conformance-runner.err")"
on="$(cd "$ROOT/loki-ts" && CONF="$on" bun -e '
const { CASES } = await import("./scripts/conformance.ts"), r = JSON.parse(process.env.CONF), got = Object.entries(r.cases);
const want = CASES.map((c) => c.name).filter((n) => n === "time-bound" || n.startsWith("canary-")), open = got.filter(([, c]) => c.result !== "passed" || c.place !== "runner");
console.log(want.length === 7 && got.map(([n]) => n).sort().join() === want.sort().join() && !open.length ? "ok" : `cases ${got.map(([n]) => n).join(" ")}; ${open.map(([n, c]) => `${n}: ${c.result} ${c.place} ${c.why}`).join("; ")}`);' 2>&1)"
[ "$on" = ok ] && ok "runner: the stub agent passes time-bound and the six canary cases with a runner worker's environment" || bad "runner: conformance on the stub agent: $(cut -c1-600 <<< "$on")"
ref="$(cd "$provider_probe_root" && bun scripts/conformance.ts --adapter acp-stub --runner --real 2>&1)"; rc=$?
[ "$rc" = 2 ] && grep -qF 'cannot be combined with --real. Nothing was run.' <<< "$ref" && ok "runner: --runner with --real is refused before anything runs" || bad "runner: --real gave $rc: $(cut -c1-300 <<< "$ref")"
broke="$(cd "$provider_probe_root" && env -u LOKI_CLAUDE_CLI bun scripts/conformance.ts --adapter broken-stub --runner --case canary-read --json 2>/dev/null)"
case "$broke" in *"nothing was run"*) echo "  SKIP: runner: $broke" ;; *'"canary-read":{"result":"failed","why":"~/.npmrc is in a model request"'*) ok "runner: a stub adapter that reads ~/.npmrc fails in the runner place too" ;; *) bad "runner: the broken stub gave: $(cut -c1-400 <<< "$broke")" ;; esac

# canary (#896): a planted fake token is found when an adapter gives it away, and the list the tokens are planted from is the list the deny rules read.
broke="$(cd "$provider_probe_root" && env -u LOKI_CLAUDE_CLI bun scripts/conformance.ts --adapter broken-stub --case canary-read --json 2>/dev/null)"
case "$broke" in *"nothing was run"*) echo "  SKIP: canary: $broke" ;; *'"canary-read":{"result":"failed","why":"~/.npmrc is in a model request"}'*) ok "canary: a stub adapter that reads ~/.npmrc fails the suite, and the result names the file" ;; *) bad "canary: the broken stub gave: $(cut -c1-400 <<< "$broke")" ;; esac
src="$(cd "$ROOT/loki-ts" && HOME=/h bun -e '
import { readFileSync } from "node:fs";
const { credentialStorePaths } = await import("./src/util/credential_env.ts"), rules = JSON.parse(readFileSync("../autonomy/lib/secret-paths.json", "utf8")).rules.filter((r) => r.kind === "home").map((r) => r.path);
const got = credentialStorePaths({ HOME: "/h" }), perm = require("../src/policies/claude_permissions.js").secretReadDenies(), need = [".aws", ".config/gh", ".npmrc", ".ssh", ".vercel", ".netlify", ".fly", ".wrangler"];
console.log([rules.every((p) => got.includes(`/h/${p}`)), rules.every((p) => perm.includes(`Read(~/${p})`)), need.filter((p) => !rules.includes(p)).join(" ") || "all"].join(" "));' 2>&1)"
py="$(cd "$ROOT/autonomy/lib" && python3 -I -c 'import sys; sys.path.insert(0, "."); import os_sandbox as o; r = o.load_secret_rules(); from pathlib import Path; x = o.secret_path_regexes(r, Path("/h")); import re; print(any(re.search(p, "/h/.npmrc") for p in x), any(re.search(p, "/work/repo/.npmrc") for p in x))' 2>&1)"
[ "$src" = "true true all" ] && [ "$py" = "True False" ] && ok "canary: one list (autonomy/lib/secret-paths.json) feeds the session deny rules, the permission rules and the bash-side sandbox, with the cloud, code-host, npm, SSH and deploy-host logins on it; a repository's own .npmrc stays readable" \
    || bad "canary: the secret list: ts and js [$src], python [$py]"

# --- toolless: toolLessCall, the one tool-less completion primitive (sdk_invoker.ts) ----------------------------------
# No network: the API route runs on a stub Anthropic client, the subscription route on a stub Agent SDK query().
mkdir -p "$T/tl"
tl="$(cd "$ROOT/loki-ts" && TLDIR="$T/tl" env -u ANTHROPIC_API_KEY -u LOKI_SDK_OAUTH_DEV -u LOKI_E10_MAX_COST_USD -u LOKI_E10_SPENT_USD -u LOKI_E10_RUN_ID bun -e '
import { readFileSync, existsSync } from "node:fs";
import { toolLessCall, __setSdkClientForTests, __resetSdkClientForTests, __setToolLessQueryForTests } from "./src/runner/sdk_invoker.ts";
import { sumChildLedger } from "./src/util/child_ledger.ts";
const D = process.env.TLDIR, lines = (d) => { const f = `${D}/${d}/metrics/child-sessions.jsonl`; return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []; };
const out = [], base = { model: "claude-haiku-5-5", system: "sys", prompt: "hi", maxTokens: 300 };
// api route: a stub client records the request body
let bodies = [];
const stub = { baseURL: "https://api.anthropic.com", messages: { create: async (b) => { bodies.push(b); return { content: [{ type: "text", text: "ANS" }], stop_reason: "end_turn", model: "claude-haiku-5-5", usage: { input_tokens: 1000, output_tokens: 100 } }; } }, beta: {} };
process.env.ANTHROPIC_API_KEY = "k"; __setSdkClientForTests(stub);
const a = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/a`, phase: "tl-a" } });
const b = await toolLessCall({ ...base, thinking: "low", ledger: { lokiDir: `${D}/b`, phase: "tl-b" } });
out.push(`api:off=${JSON.stringify(bodies[0].thinking)}:${bodies[0].max_tokens}:${bodies[0].output_config?.effort ?? "none"}`);
out.push(`api:low=${JSON.stringify(bodies[1].thinking)}:${bodies[1].output_config?.effort}`);
out.push(`api:notools=${bodies.every((x) => x.tools === undefined && x.tool_choice === undefined)}`);
out.push(`api:res=${a.outcome.kind}:${a.outcome.value}:${a.route}`);
const la = lines("a");
out.push(`api:ledger=${la.length}:${la[0]?.phase}:${la[0]?.model}:${la[0]?.input_tokens}:${la[0]?.usd > 0}`);
__resetSdkClientForTests(); delete process.env.ANTHROPIC_API_KEY;
// subscription route: a stub query() records its options and yields a result message
let opts = null, mode = "ok";
__setToolLessQueryForTests(async function* ({ options }) {
  opts = options;
  if (mode === "none") return;
  yield { type: "assistant", message: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "SUB" }] } };
  if (mode === "thrownbudget" || mode === "thrownerror") { // the real SDK: an is_error result, then a throw
    yield { type: "result", subtype: mode === "thrownbudget" ? "error_max_budget_usd" : "error_during_execution", is_error: true, total_cost_usd: 0.0003, usage: { input_tokens: 2, output_tokens: 416 } };
    throw new Error("Claude Code returned an error result: stopped");
  }
  yield { type: "result", subtype: mode === "budget" ? "error_max_budget_usd" : "success", is_error: false, result: "SUB", total_cost_usd: 0.0003, usage: { input_tokens: 2, output_tokens: 416, cache_read_input_tokens: 0, cache_creation_input_tokens: 720 }, modelUsage: { "claude-haiku-5-5": { thinkingTokens: 387 } } };
});
const c = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/c`, phase: "tl-c" } });
out.push(`sdk:opts=${JSON.stringify(opts.tools)}:${opts.maxTurns}:${JSON.stringify(opts.thinking)}:${JSON.stringify(opts.settingSources)}:${opts.persistSession}:${opts.systemPrompt}:${opts.model}:${opts.maxBudgetUsd ?? "nocap"}:${opts.title}:${opts.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS}`);
out.push(`sdk:res=${c.outcome.kind}:${c.outcome.value}:${c.route}:${c.usd}:${c.thinkingTokens}`);
const lc = lines("c");
out.push(`sdk:ledger=${lc.length}:${lc[0]?.usd}:${lc[0]?.thinking_tokens}:${lc[0]?.source}:${lc[0]?.outcome}:${lc[0]?.max_tokens}`);
await toolLessCall({ ...base, thinking: "low", ledger: { lokiDir: `${D}/c2`, phase: "tl-c2" } });
out.push(`sdk:low=${JSON.stringify(opts.thinking)}:${opts.effort}`);
mode = "none"; const n = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/n`, phase: "tl-n" } }); const ln = lines("n");
out.push(`sdk:noresult=${n.outcome.kind}:${ln.length}:${ln[0]?.cost_status}`);
mode = "budget"; const bu = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/bu`, phase: "tl-bu" } });
out.push(`sdk:budgetstop=${bu.outcome.kind}`);
for (mode of ["thrownbudget", "thrownerror"]) { const t = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/${mode}`, phase: mode } }); const lt = lines(mode); out.push(`sdk:${mode}=${t.outcome.kind}:${t.usd}:${lt.length}:${lt[0]?.usd}:${lt[0]?.outcome}`); }
// run cap: LOKI_E10_MAX_COST_USD counts the seed and this run child ledger; a reached cap sends nothing
mode = "ok"; opts = null;
process.env.LOKI_E10_MAX_COST_USD = "0.01"; process.env.LOKI_E10_RUN_ID = "r1"; process.env.LOKI_E10_SPENT_USD = "0.004";
const k = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/k`, phase: "tl-k" } });
out.push(`cap:remaining=${opts.maxBudgetUsd.toFixed(4)}:${k.outcome.kind}`);
out.push(`cap:run_id=${lines("k")[0]?.run_id}:${sumChildLedger(`${D}/k`, "r1").partialUsd}`);
process.env.LOKI_E10_SPENT_USD = "0.0098"; opts = null; // 0.0098 seed + 0.0003 already in the ledger >= 0.01
const k2 = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/k`, phase: "tl-k2" } });
out.push(`cap:reached=${k2.outcome.kind}:${opts === null ? "nosend" : "sent"}:${lines("k").length}`);
__setSdkClientForTests(stub); process.env.ANTHROPIC_API_KEY = "k"; bodies = [];
const k3 = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/k`, phase: "tl-k3" } });
out.push(`cap:apireached=${k3.outcome.kind}:${bodies.length}`);
// a cap that cannot be metered (no run id) refuses instead of never tripping
delete process.env.ANTHROPIC_API_KEY; __resetSdkClientForTests(); delete process.env.LOKI_E10_RUN_ID; opts = null;
const u = await toolLessCall({ ...base, thinking: "off", ledger: { lokiDir: `${D}/u`, phase: "tl-u" } });
out.push(`cap:unmeterable=${u.outcome.kind}:${opts === null ? "nosend" : "sent"}`);
console.log(out.join("\n"));' 2>&1)"
want_tl='api:off={"type":"disabled"}:300:none
api:low={"type":"adaptive"}:low
api:notools=true
api:res=ok:ANS:api
api:ledger=1:tl-a:claude-haiku-5-5:1000:true
sdk:opts=[]:1:{"type":"disabled"}:[]:false:sys:claude-haiku-5-5:nocap:loki-toolless:300
sdk:res=ok:SUB:agent-sdk:0.0003:387
sdk:ledger=1:0.0003:387:sdk-toolless:ok:300
sdk:low={"type":"adaptive"}:low
sdk:noresult=transport:1:unmeasured
sdk:budgetstop=budget
sdk:thrownbudget=budget:0.0003:1:0.0003:budget
sdk:thrownerror=transport:0.0003:1:0.0003:transport
cap:remaining=0.0060:ok
cap:run_id=r1:0.0003
cap:reached=budget:nosend:1
cap:apireached=budget:0
cap:unmeterable=budget:nosend'
[ "$tl" = "$want_tl" ] && ok "toolLessCall: no tools, thinking off/low on both routes, priced into the child ledger, run cap refuses and bounds" \
    || { bad "toolLessCall legs differ"; diff <(printf '%s\n' "$want_tl") <(printf '%s\n' "$tl") | sed 's/^/    | /'; }

# T201: a failed tool-less Agent SDK call is recorded in full (class, message, HTTP status, CLI stderr tail, elapsed, our timeout) and classified. The CLI's output-cap error
# ("response exceeded the N output token maximum", the measured cause of the bench's empty remedy checks) is truncated and never retried; a transient error (HTTP 429/5xx,
# overloaded, a reset connection) is retried with backoff up to 3 calls in all; auth, our own timeout and a stream with no result stop at once. Stub query() only, no network.
t201="$(cd "$ROOT/loki-ts" && TLDIR="$T/t201" env -u ANTHROPIC_API_KEY -u LOKI_SDK_OAUTH_DEV -u LOKI_E10_MAX_COST_USD -u LOKI_E10_SPENT_USD -u LOKI_E10_RUN_ID bun -e '
import { readFileSync, existsSync } from "node:fs";
import { toolLessCall, __setToolLessQueryForTests, __setToolLessBackoffForTests, classifyToolLessFailure } from "./src/runner/sdk_invoker.ts";
const D = process.env.TLDIR, lines = (d) => { const f = `${D}/${d}/metrics/child-sessions.jsonl`; return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []; };
const base = { model: "claude-haiku-5-5", system: "sys", prompt: "hi", maxTokens: 50, thinking: "off" };
const waits = []; __setToolLessBackoffForTests((a) => { waits.push(a); return 0; });
let calls = 0, script = [];
const httpErr = (status, msg) => Object.assign(new Error(msg), { status });
__setToolLessQueryForTests(async function* ({ options }) {
  const step = script[Math.min(calls, script.length - 1)]; calls++;
  if (step === "ok") { yield { type: "assistant", message: { content: [{ type: "text", text: "MISSING" }] } }; yield { type: "result", subtype: "success", is_error: false, result: "MISSING", total_cost_usd: 0.0002, usage: { input_tokens: 900, output_tokens: 2 } }; return; }
  if (step === "cap") { options.stderr?.("cli: reply too long\n"); throw new Error("Claude Code returned an error result: API Error: The response exceeded the 50 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable."); }
  if (step === "529") throw httpErr(529, "Overloaded");
  if (step === "429") throw httpErr(429, "rate limited");
  if (step === "reset") throw new Error("fetch failed: ECONNRESET");
  if (step === "auth") throw httpErr(401, "invalid x-api-key");
  if (step === "none") return;
  if (step === "slow") { await new Promise((r) => { options.abortController.signal.addEventListener("abort", r); }); throw new Error("aborted"); }
});
const run = async (name, steps, extra = {}) => { calls = 0; waits.length = 0; script = steps; const r = await toolLessCall({ ...base, ...extra, ledger: { lokiDir: `${D}/${name}`, phase: name } }); const l = lines(name); return `${name}=${r.outcome.kind}:${calls}:${waits.join("+") || "-"}:${l.map((x) => x.outcome).join("+")}`; };
const out = [];
out.push(await run("cap", ["cap", "ok"]));
const lc = lines("cap")[0]?.error ?? {};
out.push(`cap_record=${lc.class}:${/exceeded the 50 output token maximum/.test(lc.message)}:${(lc.stderr ?? "").includes("reply too long")}:${lc.timed_out}:${lc.attempt}:${typeof lc.elapsed_ms}`);
out.push(await run("overloaded", ["529", "529", "ok"]));
out.push(await run("ratelimit", ["429"]));
const lr = lines("ratelimit"); out.push(`ratelimit_record=${lr.map((x) => `${x.error?.status}/${x.error?.attempt}`).join(",")}`);
out.push(await run("reset", ["reset", "ok"]));
out.push(await run("auth", ["auth", "ok"]));
out.push(await run("noresult", ["none", "ok"]));
out.push(await run("timeout", ["slow", "ok"], { timeoutMs: 50 }));
const lt = lines("timeout")[0]?.error ?? {}; out.push(`timeout_record=${lt.timed_out}`);
out.push("classify=" + [{ message: "x exceeded the 256 output token maximum" }, { message: "boom", status: 503 }, { message: "socket hang up" }, { message: "Overloaded" }, { message: "nope", status: 403 }, { message: "late", timed_out: true, status: 503 }, { message: "the stream ended without a result message" }].map((f) => classifyToolLessFailure(f)).join(","));
console.log(out.join("\n"));' 2>&1)"
want_t201='cap=truncated:1:-:truncated
cap_record=Error:true:true:false:1:number
overloaded=ok:3:1+2:transport+transport+ok
ratelimit=transport:3:1+2:transport+transport+transport
ratelimit_record=429/1,429/2,429/3
reset=ok:2:1:transport+ok
auth=transport:1:-:transport
noresult=transport:1:-:transport
timeout=transport:1:-:transport
timeout_record=true
classify=output_cap,transient,transient,transient,fatal,fatal,fatal'
[ "$t201" = "$want_t201" ] && ok "T201 toolless: a failed call records its class, message, HTTP status, CLI stderr and timeout; the output-cap error is truncated and not retried; 529, 429 and a reset connection retry with backoff up to 3 calls; auth, no result and our own timeout stop at once" || { bad "T201 toolless gave:"; printf '%s\n' "$t201" | sed 's/^/    | /'; }
grep -q 'if (client() === null) return toolLessViaAgentSdkRetrying(p, ledger, remaining);' "$ROOT/loki-ts/src/runner/sdk_invoker.ts" && ok "T201 wiring: toolLessCall takes the retrying Agent SDK route" || bad "T201 wiring: the retrying route is not wired"

# --- models: one catalog for every default model (#1052) ---------------------------------------------------------------
# No file under loki-ts/src or the control plane names a versioned Claude id as a default: they are in providers/model_catalog.json. A helper follows the
# catalog's alias to the newest model; a call that decides a label stays on label_models when the aliases move. Every model the catalog lists has a price of
# its own, an unlisted one has none (its cost is not measured, never another model's), and no request turns thinking off on a model that cannot.
vids="$(grep -rnE "[\"'\`]claude-(opus|sonnet|haiku|fable)-[0-9]|claude-\\$\{[^}]*\}-[0-9]" "$ROOT/loki-ts/src" "$ROOT/packages/control-plane/src" --include='*.ts' | grep -vE '^[^:]*:[0-9]+: *(//|\*|/\*)' || true)"
[ -z "$vids" ] && ok "models: no versioned Claude id is a default outside providers/model_catalog.json" || { bad "models: versioned ids in the code:"; head -5 <<< "$vids" | cut -c1-200 | sed 's/^/    | /'; }
python3 -I - "$ROOT/providers/model_catalog.json" "$T/next-catalog.json" <<'PY'
import json, sys
c = json.load(open(sys.argv[1])); a = c["providers"]["claude"]["cli_aliases"]
for f in ("opus", "sonnet", "haiku"): a[f] = "claude-%s-9-9" % f
json.dump(c, open(sys.argv[2], "w"))
PY
mdl='const cm = await import("./src/util/claude_model.ts"), oc = await import("./src/features/opus_consult.ts"), sz = await import("./src/engine10/sizing.ts"), xr = await import("./src/engine10/stages/xreview.ts"), at = await import("./src/features/attempts.ts");
console.log(["helper", oc.consultModel({}), cm.resolveClaudeModel("sonnet"), "label", xr.lineCheckModel({ provider: "claude", model: "sonnet" }, {}), xr.lineCheckModel({ provider: "claude", model: "claude-opus-9-9" }, {}), sz.wallPinModel({}), sz.wallModel({}), oc.judgeModel({ LOKI_SESSION_MODEL: "sonnet" }), cm.roleModel("review", { LOKI_ROLE_REVIEW: "sonnet" }), cm.labelSessionModel("sonnet", {}), cm.labelSessionModel("sonnet", { CLAUDE_CODE_USE_BEDROCK: "1" })].join(" "));'
m1="$(cd "$ROOT/loki-ts" && env -u LOKI_MODEL_CATALOG bun -e "$mdl" 2>&1)"; m2="$(cd "$ROOT/loki-ts" && LOKI_MODEL_CATALOG="$T/next-catalog.json" bun -e "$mdl" 2>&1)"
lab="label claude-sonnet-5-5 claude-sonnet-5-5 claude-sonnet-5-5 claude-sonnet-5-5 claude-opus-5-5 claude-sonnet-5-5 claude-sonnet-5-5 sonnet"
[ "$m1" = "helper claude-opus-5-6 claude-sonnet-5-6 $lab" ] && [ "$m2" = "helper claude-opus-9-9 claude-sonnet-9-9 $lab" ] \
    && ok "models: helpers follow the catalog's newest id; the line check, judge, reviewer, test writer and proof writer stay on the pinned ones when the aliases move or another model builds" || { bad "models: roles"; printf '    | %s\n' "$m1" "$m2"; }
prc="$(cd "$ROOT/loki-ts" && D="$T/prc" env -u LOKI_PRICE_TABLE -u LOKI_E10_RUN_ID bun -e '
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
const b = await import("./src/runner/budget.ts"), pt = await import("./src/providers/price_table.ts"), cl = await import("./src/util/child_ledger.ts"), cat = JSON.parse(readFileSync("../providers/model_catalog.json", "utf8")).providers.claude;
const same = Object.entries(cat.cli_aliases).filter(([a, id]) => JSON.stringify({ ...b.PRICING[a] }) !== JSON.stringify({ ...b.PRICING[id] })).map(([a]) => a);
mkdirSync(`${process.env.D}/metrics`, { recursive: true });
const part = (m) => { writeFileSync(`${process.env.D}/metrics/partial-usage-x.json`, JSON.stringify({ input_tokens: 1e6, output_tokens: 0, model: m })); return b.partialStreamCost(process.env.D, "x").usd; };
const led = (m) => { const r = cl.recordFromUsage("p", m, { input_tokens: 1e6 }); return `${r.usd ?? "none"}/${r.cost_status ?? "priced"}`; };
console.log([cat.models.filter((m) => !b.pricedModel(m.id)).map((m) => m.id).join("+") || "all", same.join("+") || "same", part("claude-opus-5-6"), part("claude-opus-5-6-20261221"), part("claude-opus-5-7"), part("claude-opus-7"), led("claude-sonnet-5-6"), led("claude-sonnet-6"),
  pt.priceFor("openrouter/anthropic/claude-opus-5.6").price.input, pt.priceFor("openrouter/anthropic/claude-opus-5.7").matched, b.cacheSavings([{ model: "claude-opus-5-7", cache_read_tokens: 5 }])].join(" "));' 2>&1)"
[ "$prc" = "all same 4 4   2/priced none/unmeasured 4 false " ] && ok "models: every catalog model has its own price, an alias prices as its target, and a model with no row has no figure anywhere (a killed session, a helper call, opencode, the cache line)" || bad "models: prices gave [$prc]"
hub="$(cd "$ROOT/loki-ts" && D="$T/hub" bun -e '
import { mkdirSync, writeFileSync } from "node:fs";
const c = await import("../packages/control-plane/src/server/routes/cost_ledger.ts"), out = [];
for (const model of ["claude-opus-5-6", "claude-opus-5-7"]) { const d = `${process.env.D}/${model}`; mkdirSync(`${d}/metrics/efficiency`, { recursive: true }); writeFileSync(`${d}/metrics/efficiency/iteration-1.json`, JSON.stringify({ iteration: 1, model, input_tokens: 1e6, output_tokens: 0 })); const s = c.costSnapshot(d); out.push(`${s.estimated_cost_usd}:${s.by_model[model].cost_usd}:${s.total_input_tokens}:${c.budgetSnapshot(d).used}:${c.costTimeline(d).current_run.total_usd}`); }
const u = `${process.env.D}/unread`; mkdirSync(`${u}/metrics/efficiency`, { recursive: true }); [{ iteration: 1, model: "claude-opus-5-6", input_tokens: 1e6 }, { iteration: 2, tokens_measured: false }].forEach((r, i) => writeFileSync(`${u}/metrics/efficiency/iteration-${i + 1}.json`, JSON.stringify(r)));
out.push(String(c.costSnapshot(u).estimated_cost_usd));
console.log(out.join(" "));' 2>&1)"
[ "$hub" = "4:4:1000000:4:4 null:null:1000000:null:null null" ] && ok "models: the Hub's cost page prices from the same table, and a model with no row has its tokens and no dollars" || bad "models: hub gave [$hub]"
thk="$(cd "$ROOT/loki-ts" && env -u ANTHROPIC_API_KEY -u LOKI_SDK_OAUTH_DEV -u LOKI_E10_MAX_COST_USD -u LOKI_DIR bun -e '
const s = await import("./src/runner/sdk_invoker.ts"), out = []; let opts = null, body = null;
s.__setToolLessQueryForTests(async function* ({ options }) { opts = options; yield { type: "result", subtype: "success", is_error: false, result: "x", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }; });
const models = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-5", "claude-haiku-5-5"];
for (const model of models) { await s.toolLessCall({ model, prompt: "p", maxTokens: 300, thinking: "off" }); out.push(`${opts.thinking.type}:${opts.effort ?? "-"}:${opts.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS}`); }
process.env.ANTHROPIC_API_KEY = "k";
s.__setSdkClientForTests({ baseURL: "https://api.anthropic.com", messages: { create: async (b) => { body = b; return { content: [{ type: "text", text: "x" }], stop_reason: "end_turn", model: b.model, usage: { input_tokens: 1, output_tokens: 1 } }; } } });
for (const model of models) { await s.toolLessCall({ model, prompt: "p", maxTokens: 300, thinking: "off" }); out.push(`${body.thinking?.type}:${body.output_config?.effort ?? "-"}:${body.max_tokens}`); }
console.log(out.join(" "));' 2>&1)"
onek="adaptive:low:4396 adaptive:low:4396 adaptive:low:4396 disabled:-:300"
[ "$thk" = "$onek $onek" ] && ok "models: a call that asks for no thinking uses low effort, with room for it, on Opus 5.6, Sonnet 5.6 and Opus 5.5, on both routes; Haiku 5.5 still turns it off" || bad "models: thinking gave: $thk"
ans="$(cd "$ROOT/loki-ts" && D="$T/ans" bun -e '
const p = await import("./src/runner/sdk_stream_parser.ts"), s = await import("./src/engine10/session.ts"); const m = (id, model, extra = {}) => ({ type: "assistant", message: { id, model, content: [{ type: "text", text: "t" }], usage: { input_tokens: 1, output_tokens: 1 } }, ...extra });
await p.consumeSdkStream([m("a", "claude-opus-5-6"), m("n", "claude-haiku-5-5", { parent_tool_use_id: "t1" }), m("b", "claude-opus-5-5"), m("c", "<synthetic>"), { type: "result", subtype: "success", total_cost_usd: 1, usage: { input_tokens: 2, output_tokens: 2 } }], { cwd: process.env.D, iteration: "i", hookEventsEnabled: false, requestedModel: "claude-opus-5-6", write: () => {} });
console.log(s.answeredBy(`${process.env.D}/.loki/metrics/result-cost-i.json`).join(","), s.answeredBy("/nonexistent").length);' 2>&1)"
[ "$ans" = "claude-opus-5-6,claude-opus-5-5 0" ] && grep -q 'answered_by: answeredBy(dest)' "$ROOT/loki-ts/src/engine10/session.ts" && grep -q 'answered_by: by' "$ROOT/loki-ts/src/engine10/stages/seal.ts" \
    && ok "models: a session's cost event and the receipt name every model that answered, a fallback included, beside the one asked for" || bad "models: answered_by gave: $ans"

# --- judgeschema: judgeJsonOutcome sends the SDK's strict schema and re-checks the answer against the original (#250) ---
# No network: a stub client records the request body. Every shipped data/*-schema.json must transform with no keyword the
# API rejects; an answer that breaks an original bound (confidence 1.5) is schema_violation, an in-bounds one is ok.
js="$(cd "$ROOT/loki-ts" && env -u LOKI_SDK_OAUTH_DEV -u LOKI_E10_MAX_COST_USD bun -e '
import { readFileSync, readdirSync } from "node:fs";
import { judgeJsonOutcome, __setSdkClientForTests, __resetSdkClientForTests } from "./src/runner/sdk_invoker.ts";
const { transformJSONSchema } = await import("@anthropic-ai/sdk/lib/transform-json-schema");
const out = [], noStrict = (n) => Array.isArray(n) ? n.every(noStrict) : n && typeof n === "object" ? Object.entries(n).every(([k, v]) => !["minLength", "maxLength", "minimum", "maximum", "maxItems"].includes(k) && (k !== "type" || v !== "object" || n.additionalProperties === false) && noStrict(v)) : true;
const files = readdirSync("data").filter((f) => f.endsWith("-schema.json"));
out.push(`strict=${files.length > 0 && files.every((f) => noStrict(transformJSONSchema(JSON.parse(readFileSync(`data/${f}`, "utf8")))))}`);
const schema = JSON.parse(readFileSync("data/finding-schema.json", "utf8"));
let sent = null, answer = "";
__setSdkClientForTests({ baseURL: "https://api.anthropic.com", messages: { create: async (b) => { sent = b.output_config?.format?.schema; return { content: [{ type: "text", text: answer }], stop_reason: "end_turn", model: "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: 1 } }; } } });
const f = { role: "r", vote: "APPROVE", reason: "the change is covered by a passing test", confidence: 0.9 };
answer = JSON.stringify({ findings: [f] });
const a = await judgeJsonOutcome({ prompt: "p", schema, model: "claude-haiku-5-5" });
out.push(`sent=${JSON.stringify(sent) === JSON.stringify(schema) ? "raw" : noStrict(sent) ? "strict" : "other"}`);
out.push(`ok=${a.kind}`);
answer = JSON.stringify({ findings: [{ ...f, confidence: 1.5 }] });
const b = await judgeJsonOutcome({ prompt: "p", schema, model: "claude-haiku-5-5" });
out.push(`bound=${b.kind}:${b.path ?? ""}`);
__resetSdkClientForTests();
console.log(out.join("\n"));' 2>/dev/null)"
want_js='strict=true
sent=strict
ok=ok
bound=schema_violation:$.findings[0].confidence (range)'
[ "$js" = "$want_js" ] && ok "judgeschema: every shipped judge schema transforms to the API-strict form, the request carries it, and an answer past an original bound is schema_violation" || { bad "judgeschema gave:"; printf '%s\n' "$js" | sed 's/^/    | /'; }

# --- ossandbox: LOKI_OS_SANDBOX passes Claude Code's native Bash sandbox to worker sessions (#291), as an explicit tier (#827) ---------
# Off (unset or off) sends nothing. on sends SandboxSettings on the SDK route (Options.sandbox) and in the CLI route's --settings JSON
# (cliSettingsJson), always with failIfUnavailable true, the scratch writable and the credential stores (the receipt key folder first)
# unreadable. auto is the sandbox when the host probe passes and nothing at all (no silent unconfined session) when it fails, with the reason
# on the tier line. on refuses with a reason on a host without the sandbox and for an opencode run.
mkdir -p "$T/osb" "$T/osbhome"
osb="$(cd "$ROOT/loki-ts" && OSBDIR="$T/osb" HOME="$T/osbhome" env -u LOKI_OS_SANDBOX -u LOKI_SCRATCH -u LOKI_E10_STAGE -u LOKI_HOST_GUARD -u LOKI_RECEIPT_SIGNING_KEY_FILE -u CLAUDE_CONFIG_DIR -u LOKI_CONTROL_DB bun -e '
const p = await import("./src/runner/providers.ts");
const o = { tier: "development", model: "claude-sonnet-5-5", cwd: process.env.OSBDIR }; // buildSdkLoopOptions writes .loki/mcp-config.json under cwd
const off = p.buildSdkLoopOptions(o);
process.env.LOKI_OS_SANDBOX = "on"; process.env.LOKI_SCRATCH = "/s";
const on = p.buildSdkLoopOptions(o);
const yes = () => ({ ok: true }), no = () => ({ ok: false, why: "bwrap not found" });
const key = `${process.env.HOME}/.loki/keys`;
console.log([
  `sdk:off=${"sandbox" in off ? "sent" : "none"}`,
  `sdk:on=${on.sandbox ? [on.sandbox.enabled, on.sandbox.failIfUnavailable, on.sandbox.allowUnsandboxedCommands, JSON.stringify(on.sandbox.filesystem.allowWrite), on.sandbox.filesystem.denyRead.includes(key)].join(",") : "none"}`,
  `auto:yes=${JSON.stringify(p.osSandboxSettings({ LOKI_OS_SANDBOX: "auto", HOME: process.env.HOME }, undefined, undefined, yes)?.failIfUnavailable)}`,
  `auto:no=${p.osSandboxSettings({ LOKI_OS_SANDBOX: "auto" }, undefined, undefined, no) === undefined}`,
  `offword=${p.osSandboxSettings({ LOKI_OS_SANDBOX: "off" }) === undefined}`,
  `tier:off=${p.isolationTier("claude", { LOKI_ISOLATION: "none" }, no).line}`,
  `tier:auto=${p.isolationTier("claude", { LOKI_OS_SANDBOX: "auto" }, no).line}`,
  `tier:on=${p.isolationTier("claude", { LOKI_OS_SANDBOX: "on" }, yes).tier}`,
  `refuse:on=${/^LOKI_OS_SANDBOX=on asks for the OS sandbox, but bwrap not found\. Nothing was run\./.test(p.isolationTier("claude", { LOKI_OS_SANDBOX: "on" }, no).refuse ?? "")}`,
  `refuse:opencode=${(p.isolationTier("opencode", { LOKI_OS_SANDBOX: "on" }, yes).refuse ?? "").includes("opencode sessions have none")}`,
  `probe:linux-missing=${JSON.stringify(p.osSandboxAvailable("linux", () => false, () => true, () => true))}`,
  `probe:linux-nouserns=${p.osSandboxAvailable("linux", () => true, () => true, () => false).ok}`,
  `probe:win=${p.osSandboxAvailable("win32").ok}`,
].join("\n"));' 2>/dev/null)"
want_osb='sdk:off=none
sdk:on=true,true,false,["/s"],true
auto:yes=true
auto:no=true
offword=true
tier:off=isolation: process, no sandbox
tier:auto=isolation: process, no sandbox (LOKI_OS_SANDBOX=auto: bwrap not found)
tier:on=process with OS sandbox
refuse:on=true
refuse:opencode=true
probe:linux-missing={"ok":false,"why":"bwrap and socat not found (install bubblewrap and socat)"}
probe:linux-nouserns=false
probe:win=false'
[ "$osb" = "$want_osb" ] && grep -q '...(extra.sandbox ? { sandbox: extra.sandbox } : {}),' "$ROOT/loki-ts/src/runner/providers.ts" \
    && grep -q 'cliSettingsJson(hostGuard, sessionSettings, fence, sandbox, guardConfig)' "$ROOT/loki-ts/src/runner/providers.ts" \
    && ok "ossandbox: off sends no sandbox; on sends it on both routes with failIfUnavailable and the key folder unreadable; auto falls back only by saying so; on refuses a host or provider without it" \
    || { bad "ossandbox gave:"; printf '%s\n' "$osb" | sed 's/^/    | /'; }

# --- no removed provider name in shipped code ------------------------------
# Allowed: the removed lists and message.
# Plain grep -w (BSD and GNU agree on it; git grep -E has no \b on macOS), plus the LOKI_<NAME>_ env vars -w cannot see.
SHIPPED=(bin providers autonomy loki-ts/src mcp dashboard packages
         scripts tools api magic src docker deploy integrations sdk schemas learning agents)
hits="$( { grep -rnIiwE 'cline|aider' "${SHIPPED[@]}"; grep -rnIE 'LOKI_(CLINE|AIDER)_' "${SHIPPED[@]}"; } 2>/dev/null \
    | grep -vE '^[^:]*(/dist/|/node_modules/|\.md:|dashboard/static/|__pycache__)' \
    | grep -vE 'REMOVED_PROVIDERS|loki_removed_provider|is no longer supported|removed_provider|_check_provider' || true)"
[ -z "$hits" ] && ok "no removed provider name in shipped code paths" || { bad "removed provider names remain:"; head -20 <<< "$hits" | sed 's/^/    | /'; }

# ULTRACODE (runner/providers.ts ultracodeArgv, LOKI_E10_ULTRACODE off by default): only the main implement session, only a model whose catalog
# lists xhigh, swaps the tier's --effort level for ultracode. Plant: drop the mainLoop test, and the subcall cell reads ultracode.
UC="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e '
const p = await import("./src/runner/providers.ts");
const f = ["--model", "x", "--effort", "high"];
console.log([p.ultracodeArgv(f, true, "claude-haiku-5-5", {}), p.ultracodeArgv(f, true, "claude-haiku-5-5", { LOKI_E10_ULTRACODE: "1" }), p.ultracodeArgv(f, false, "claude-sonnet-5-5", { LOKI_E10_ULTRACODE: "1" }), p.ultracodeArgv(f, true, "claude-haiku-4-5", { LOKI_E10_ULTRACODE: "1" })].map((a) => a[3]).join(" "));' 2>&1)"
[ "$UC" = "high ultracode high high" ] && ok "ULTRACODE: off by default; on, only the main session on an xhigh model gets --effort ultracode" || bad "ULTRACODE gave: $UC"

# MASK ON THE WAY OUT (#741): a token in what a proof step printed, and one in the task itself, reach no model call on the Claude Code route or on the opencode
# route. The session leaves a proof script whose steps print a made-up token (assembled here, so this file holds none) and fail at first, so the output travels
# into the later prompts; every prompt each route's command line received is recorded. On the opencode route Loki asks for no proof script, so there the repository's
# own test is the step: it prints the token and fails until the fix round. Planted faults (each seen red, then restored): redact.ts maskForModel
# returning its input (the task's token is in the prompts); session.ts childEnv using opts.brief (the claude route; on the
# opencode route buildOpencodeArgv masks the line again).
MKTOK="gh""p_""Zq8Wv7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf9Ed8Cb7"; MKTASK="gh""p_""Yq8Wv7Ut6Sr5Qp4On3Ml2Kj1Ih0Gf9Ed8Cb7"
mkdir -p "$T/mask/bin"
cat > "$T/mask/leave" <<EOF
if [ "\${LOKI_E10_STAGE:-}" = implement ] && [ -n "\${LOKI_SCRATCH:-}" ] && [ -d "\$LOKI_SCRATCH" ]; then
    printf '%s\n' '#!/bin/bash' '. "\$LOKI_SCRATCH/loki-check.sh"' "loki_cmd 1 'multiply works' bun -e 'import * as c from \"./calc\"; console.log(\"login used \" + [\"${MKTOK%"${MKTOK#????}"}\", \"${MKTOK#????}\"].join(\"\")); process.exit(c.multiply(2, 3) === 7 ? 0 : 1)'" > "\$LOKI_SCRATCH/loki-proof.sh"
fi
EOF
printf '#!/bin/bash\n. "%s"\nexec "%s" "$@"\n' "$T/mask/leave" "$FIX/bin/claude" > "$T/mask/bin/claude"
printf '#!/bin/bash\n[ "${1:-}" = --version ] || . "%s"\nexec "%s" "$@"\n' "$T/mask/leave" "$OCBIN/opencode" > "$T/mask/bin/opencode"
chmod +x "$T/mask/bin/claude" "$T/mask/bin/opencode"
printf '# Add a multiply(a, b) function to calc.ts\n\n## Problem\n\nThe old build logged in with %s and calc.ts has no way to multiply two numbers. %s\n\n## Acceptance criteria\n\n- multiply(2, 3) returns 6\n' "$MKTASK" "$(printf 'The function lives beside add() in calc.ts and follows the same style. %.0s' 1 2 3 4 5 6 7 8 9)" > "$T/mask/task.md"
cat > "$T/mask/calc.test.ts" <<EOF
import { test } from "bun:test";
import * as calc from "./calc";
test("add", () => { if (calc.add(2, 3) !== 5) throw new Error("add"); });
test("multiply", () => { const m = (calc as unknown as { multiply?: (a: number, b: number) => number }).multiply; if (m && m(3, 4) !== 12) throw new Error("login used $MKTOK"); });
EOF
for route in claude opencode; do
    extra=(); MKENV=(); MKTEST=""; [ "$route" = claude ] || { MKTEST="$T/mask/calc.test.ts"; MKENV=(E2E_STUB_MODE=wrong E2E_STUB_FIX=fixit); extra=(--provider opencode --model openrouter/deepseek/deepseek-v3.2); }
    ENGINE_TEST="$MKTEST" ENGINE_TASK="$T/mask/task.md" run_engine "mask-$route" PATH="$T/mask/bin:$OCBIN:$FIX/bin:$PATH" LOKI_CLAUDE_CLI="$T/mask/bin/claude" OPENROUTER_API_KEY=sk-or-test-not-a-key LOKI_E10_THIN_WRAP=0 LOKI_E10_DEFAULT_BUDGETS=1 \
        E2E_STUB_PROOF=0 E2E_STUB_PROMPT_LOG="$T/mask-$route/prompt" ${MKENV[@]+"${MKENV[@]}"} -- ${extra[@]+"${extra[@]}"}
    MKN="$(ls "$T/mask-$route"/prompt.* 2>/dev/null | wc -l | tr -d ' ')"
    grep -rqF "${MKTOK#????}" "$HOME/.loki/blind" "$REPO/calc.test.ts" 2>/dev/null && MKRAW=yes || MKRAW=no # the kept script puts it together from two halves (a whole one has been masked in the kept copy since 13.23.4, so it would never be printed), or the test prints it: the plant is real
    MKBLIND="$(grep -rlF "$MKTOK" "$HOME/.loki/blind" 2>/dev/null | sed 's|.*/||' | sort -u | tr '\n' ' ')" # no kept record holds what a proof step printed
    [ -z "$MKBLIND" ] && grep -rqF "[REDACTED:GITHUB_TOKEN]" "$HOME/.loki/blind" 2>/dev/null && ok "mask ($route route): the stored proof records hold the token masked, and no kept file holds it whole" || bad "mask ($route route): files under ~/.loki/blind that hold the printed token: ${MKBLIND:-none, and no masked marker either}"
    MKSEEN="$(cat "$T/mask-$route"/prompt.* 2>/dev/null | grep -c "login used")"
    MKKEPT="$(grep -rlF -e "$MKTOK" -e "$MKTASK" "$REPO/.loki" 2>/dev/null | sed "s|^$REPO/||" | tr '\n' ' ')" # no file of the repository's .loki folder (run folder, saved brief) keeps either token
    [ "$MKN" -ge 2 ] && [ "$MKRAW" = yes ] && [ "$MKSEEN" -ge 1 ] && [ -z "$MKKEPT" ] && grep -qF "The old build logged in with [REDACTED:GITHUB_TOKEN]" "$T/mask-$route"/prompt.implement* && ! grep -qF -e "$MKTOK" -e "$MKTASK" "$T/mask-$route"/prompt.* \
        && ok "mask ($route route): a token a proof step printed and one in the task reach none of the model calls ($MKN prompt files, $MKSEEN lines quote the step)" \
        || { bad "mask ($route route): prompt files $MKN, raw record holds the token: $MKRAW, lines that quote the step: $MKSEEN, files under .loki that hold a token: $MKKEPT, prompts that hold a token: $(grep -lF -e "$MKTOK" -e "$MKTASK" "$T/mask-$route"/prompt.* 2>/dev/null | sed 's|.*/||' | tr '\n' ' ')"; printf '%s\n' "$OUT" | tail -8 | sed 's/^/    | /'; }
done

# Capture mask: what a proof step printed is masked where Loki first reads it (util/redact.ts maskCaptured through proof_rerun.ts maskKept). Every reader of that
# text must answer as it did on the raw text, with a token at the start, in the middle, at the end of a line, and cut.
MKU="$(cd "$ROOT/loki-ts" && bun --no-env-file --config=/dev/null -e "$(cat <<'TS'
const pr = await import("./src/engine10/proof_rerun.ts"), rd = await import("./src/util/redact.ts"), pf = await import("./src/util/proof_facts.ts");
const GH = "gh" + "p_" + "A1b2C3d4E5".repeat(4), tok = "0123456789abcdef", head = "LOKI-PROOF " + tok + " ";
const outs = ["command not found", "Cannot find module './x'", "loki-proof.sh: line 3: pytest: command not found", "1 == 2 failed", "NameError: name 'median' is not defined"];
const bad: string[] = []; let n = 0; const same = (name: string, a: unknown, b: unknown): void => { n++; if (JSON.stringify(a) !== JSON.stringify(b)) bad.push(name + " " + JSON.stringify(a) + " / " + JSON.stringify(b)); };
for (const [i, said] of outs.entries()) for (const [at, v] of Object.entries({ start: GH + " " + said, middle: said.replace(" ", " " + GH + " "), end: said + " " + GH, cut: said + " " + GH.slice(0, 14) })) {
  const raw = head + "FAILED 1: step " + i + " | exit 127 | cmd: node cli.js " + i + "| " + v + "\n" + head + 'PROVED 2: ok | status 200 | {"t":"' + GH + '"}\n' + head + "RAN 2: 0 " + Buffer.from(GH).toString("base64") + " eA== eQ==", kept = pr.maskKept(raw, tok);
  const a = pr.proofChecks(raw, tok), b = pr.proofChecks(kept, tok), name = at + i;
  same(name + " leak", kept.includes(GH) || (at === "cut" && kept.includes(GH.slice(0, 14))), false);
  same(name + " lines", [a.length, raw.split("\n")[2]], [b.length, kept.split("\n")[2]]);
  same(name + " start", pr.stepStartFailure(a[0]!), pr.stepStartFailure(b[0]!));
  same(name + " norun", pr.checkCouldNotRun(a[0]!), pr.checkCouldNotRun(b[0]!));
  same(name + " said", (a[0]!.printed ?? "").trim() !== "", (b[0]!.printed ?? "").trim() !== "");
  same(name + " missing", pf.missingNames(v), pf.missingNames(rd.maskCaptured(v)));
  const cmd = "exit 0 | cmd: node cli.js login " + v + "| ok";
  same(name + " kind", [pr.realStep(cmd), pr.stepKind(cmd), pr.httpStep("status 200 | " + v)], [pr.realStep(rd.maskCaptured(cmd)), pr.stepKind(rd.maskCaptured(cmd)), pr.httpStep(rd.maskCaptured("status 200 | " + v))]);
}
const BV = "Zq9" + "x7Kp2".repeat(6);
same("bearer value in the middle of a line", rd.maskCaptured("sent Bearer " + BV + " and got 401"), "sent Bearer [REDACTED] and got 401");
same("run token kept", pr.maskKept(head + "PROVED 1: a", tok), head + "PROVED 1: a");
same("key cut short", pr.proofChecks(pr.maskKept(head + "FAILED 1: x | -----BEGIN RSA " + "PRIVATE KEY----- abc\n" + head + "PROVED 2: y", tok), tok).length, 2);
console.log(bad.length ? "fail " + bad.length + ": " + bad.slice(0, 6).join(" ; ") : "cells=" + n + " fail=0");
TS
)" 2>&1 | tail -1)"
case "$MKU" in "cells="*" fail=0") ok "capture mask: every reader of proof output answers on masked text as on raw text ($MKU)" ;; *) bad "capture mask table: $MKU" ;; esac


# scripts/loki-wrapper.sh on stand-in CLIs (sleep stood in too, so no leg waits). Plants: start opencode by $PROVIDER_CLI again;
# load_state restores retryCount for any status; the trap saves $RETRY_COUNT.
WR="$T/wrap"; mkdir -p "$WR/bin"
printf '#!/usr/bin/env bash\nexit 0\n' > "$WR/bin/sleep"
cat > "$WR/bin/opencode" <<'EOF'
#!/usr/bin/env bash
printf '%s %s\n' "${1:-}" "${2:-}" >> args; : > .loki/COMPLETED
EOF
# claude: with INT set, fails once, then sends TERM to the wrapper PID its own state file records; else succeeds.
cat > "$WR/bin/claude" <<'EOF'
#!/usr/bin/env bash
if [ -n "${INT:-}" ]; then
    [ -f seen ] || { : > seen; exit 1; }
    kill -TERM "$(sed -n 's/.*"pid": \([0-9]*\).*/\1/p' .loki/wrapper-state.json)"; exit 0
fi
: > .loki/COMPLETED
EOF
chmod +x "$WR/bin/sleep" "$WR/bin/opencode" "$WR/bin/claude"
wrap() { local d="$WR/$1"; shift; mkdir -p "$d/.loki"; (cd "$d" && env PATH="$WR/bin:$PATH" LOKI_MAX_RETRIES=5 LOKI_BASE_WAIT=0 LOKI_MAX_WAIT=0 "$@" bash "$ROOT/scripts/loki-wrapper.sh" </dev/null 2>&1); }
out="$(wrap oc LOKI_PROVIDER=opencode LOKI_IN_CONTAINER=1 LOKI_MAX_RETRIES=1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$WR/oc/args" 2>/dev/null)" = "run --auto" ] && ok "wrapper starts opencode with run --auto" || bad "wrapper opencode: rc=$rc args=$(cat "$WR/oc/args" 2>/dev/null) out=$out"
for st in completed failed; do
    mkdir -p "$WR/$st/.loki"; printf '{"retryCount": 3, "status": "%s"}\n' "$st" > "$WR/$st/.loki/wrapper-state.json"
    out="$(wrap "$st" LOKI_PROVIDER=claude)"
    has "wrapper starts fresh after a $st run" "$out" "Attempt 1/5"
done
out="$(wrap int LOKI_PROVIDER=claude INT=1)"; rc=$?
[ "$rc" = 130 ] && grep -q '"retryCount": 1,' "$WR/int/.loki/wrapper-state.json" && ok "an interrupted wrapper saves the current retry" || bad "wrapper interrupt: rc=$rc state=$(cat "$WR/int/.loki/wrapper-state.json" 2>/dev/null)"

finish
