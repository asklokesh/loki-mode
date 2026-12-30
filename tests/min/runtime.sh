#!/usr/bin/env bash
# Runtime (13.4.0): runs one fixture per lane. Each fixture is a bun script that prints ok/bad lines and exits 1 on any bad.
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

for k in keep hub store box kube charts stop ledger; do
    if [ "${1:-}" = --enterprise-supplement ]; then
        case "$k" in
            keep) _min_supplement_case runtime-keep 'starter|ok a run that ends with its starter lives while it does and stops after a hard kill of it' \
                      "chat|ok the setup steps name what the chat system's pages show" ;;
            hub) _min_supplement_case runtime-hub 'refused|ok a scoped token without fleet:stop is refused on POST /v1/stop' \
                     'operator|ok an operator passes the scope check on POST /v1/stop' ;;
            store)
                echo 'SKIP  runtime-store-postgres: optional extra store backend requires a PostgreSQL server'
                _min_supplement_case runtime-store 'file|ok file: two writers racing one seq: exactly one wins' \
                    'sqlite|ok sqlite: two writers racing one seq: exactly one wins' 'holder|ok file: a lock names its holder' ;;
            box)
                echo 'SKIP  runtime-box-isolation: probes 6, 7 and 8 require a real container and network gate'
                _min_supplement_case runtime-box 'container|ok conformance report names a stand-in container driver' \
                    'proxy|ok the proxy asks only for a name the lock does not hold' ;;
            kube)
                echo 'SKIP  runtime-kube-isolation: probes 6, 7 and 8 require a real cluster and network gate'
                _min_supplement_case runtime-kube 'sweep|ok conformance 10 the sweep deletes only what ended, reports the unknown, and never more than half' \
                    "view|ok view with no cluster address reads the container runtimes and says today's worker is used" ;;
            charts) echo 'SKIP  runtime-charts: separate Helm rendering requires host tooling' ;;
            stop) _min_supplement_case runtime-stop 'lift|ok stoppedFor finds a goal stop until it is lifted' ;;
            ledger)
                # The stub gh reports a matching remote head. Its push helper
                # resets the environment but keeps PATH, so also fence Git here.
                if git_bin="$(type -P git)" && mkdir "$T/git-bin" &&
                   printf '%s\n' '#!/usr/bin/env bash' 'export GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0' > "$T/git-bin/git" &&
                   printf 'exec %q "$@"\n' "$git_bin" >> "$T/git-bin/git" && chmod 700 "$T/git-bin/git"; then
                    PATH="$T/git-bin:$PATH" _min_supplement_case runtime-ledger 'unknown|ok a previous refusal cannot clear a later unresolved deploy intent' \
                        'closed|ok push-pr opens none for a closed one (rc 8)' 'merged|ok push-pr opens a new one after a merge (rc 0)'
                else
                    bad "runtime-ledger could not restrict Git to local files"
                fi ;;
            *) bad "unclassified runtime-$k" ;;
        esac
        continue
    fi
    f="$ROOT/tests/min/fixtures/runtime-$k.ts"
    if [ ! -f "$f" ]; then
        echo "skipped: runtime-$k (no fixture)"
        continue
    fi
    mkdir -p "$T/home-$k"
    if HOME="$T/home-$k" bun "$f" "$ROOT" >"$T/out-$k.txt" 2>&1; then
        ok "runtime-$k"
    else
        { grep '^bad' "$T/out-$k.txt"; tail -8 "$T/out-$k.txt"; } | sed 's/^/    /' # the red lines first: the last lines alone hid them
        bad "runtime-$k"
    fi
done
finish
