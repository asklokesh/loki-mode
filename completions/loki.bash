#!/bin/bash

_loki_completion() {
    local cur prev words cword
    _init_completion || return

    # Main subcommands: exactly the 11 KEEP commands of loki-ts/src/cli/registry.ts
    # (tests/min/cli-entrypoints.sh compares them). Hidden commands still dispatch and
    # keep their own flag completion in the case blocks below.
    local main_commands="start chat status verify receipt stop undo deploy doctor config control"

    # 1. If we are on the first argument (subcommand)
    if [[ $cword -eq 1 ]]; then
        COMPREPLY=( $(compgen -W "${main_commands}" -- "$cur") )
        return 0
    fi

    # 2. Handle subcommands and their specific flags/args
    case "${words[1]}" in
        start|quick)
            # If the previous word was --provider, show provider names
            if [[ "$prev" == "--provider" ]]; then
                # Keep in sync with providers/loader.sh SUPPORTED_PROVIDERS.
                COMPREPLY=( $(compgen -W "claude opencode" -- "$cur") )
                return 0
            fi

            # If the word starts with a dash, show flags
            # Rule: list every flag bin/loki routes (Bun/engine10 ones such as --model, --max-cost, --spec, --no-pr too), not only cmd_start's own.
            if [[ "$cur" == -* ]]; then
                local flags="--provider --max-iterations --parallel --background --bg --simple --complex --github --no-dashboard --sandbox --skip-memory --cost --spec --spec-first --dry-run --yes --budget --attempts --model --isolation --max-cost --label --limit --answer --no-pr --explain-route --brief --worktree --pr --ship --detach --workspace --deploy --health-url --auto-rollback --destination --canary --domain --env-file --resume --fresh --help"
                COMPREPLY=( $(compgen -W "${flags}" -- "$cur") )
                return 0
            fi

            # Bias toward the spec-shaped files Loki actually accepts
            # (.md/.json/.txt/.yaml/.yml), plus directories so the user can still
            # navigate into a subfolder. This makes the most-common command
            # tab-driven and typo-proof, cutting "PRD file not found" mistakes.
            # If the spec-filtered set is empty (no specs here), fall back to
            # generic file completion so nothing the user could type is lost.
            local _specs _dirs _eg_was_set=0
            shopt -q extglob && _eg_was_set=1
            shopt -s extglob
            _specs=$(compgen -f -X '!*.@(md|json|txt|yaml|yml)' -- "$cur")
            [[ "$_eg_was_set" -eq 0 ]] && shopt -u extglob
            _dirs=$(compgen -d -- "$cur")
            if [[ -n "$_specs" || -n "$_dirs" ]]; then
                COMPREPLY=( $_specs $_dirs )
            else
                COMPREPLY=( $(compgen -f -- "$cur") )
            fi
            ;;

        council)
            local council_cmds="status verdicts convergence force-review report config help"
            COMPREPLY=( $(compgen -W "${council_cmds}" -- "$cur") )
            ;;

        memory)
            local memory_cmds="list show search stats export clear dedupe index timeline consolidate economics retrieve lessons learn promote forget episode pattern skill vectors brief help"
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--task --recent --repo --help" -- "$cur") )
                return 0
            fi
            COMPREPLY=( $(compgen -W "${memory_cmds}" -- "$cur") )
            ;;

        knowledge)
            COMPREPLY=( $(compgen -W "show on off export compact standards --json --help" -- "$cur") )
            ;;

        compound)
            local compound_cmds="list show search run stats help"
            COMPREPLY=( $(compgen -W "${compound_cmds}" -- "$cur") )
            ;;

        provider)
            if [[ $cword -ge 3 && ( "${words[2]}" == "list" || "${words[2]}" == "info" ) ]]; then
                COMPREPLY=( $(compgen -W "--json" -- "$cur") )
                return 0
            fi
            local provider_cmds="show set list info matrix help"
            COMPREPLY=( $(compgen -W "${provider_cmds}" -- "$cur") )
            ;;

        config)
            local config_cmds="show init edit path help"
            COMPREPLY=( $(compgen -W "${config_cmds}" -- "$cur") )
            ;;

        dashboard)
            local dashboard_cmds="start stop status url open help"
            COMPREPLY=( $(compgen -W "${dashboard_cmds}" -- "$cur") )
            ;;

        sandbox)
            local sandbox_cmds="start stop status logs shell build help"
            COMPREPLY=( $(compgen -W "${sandbox_cmds}" -- "$cur") )
            ;;

        notify)
            local notify_cmds="test slack discord webhook status help"
            COMPREPLY=( $(compgen -W "${notify_cmds}" -- "$cur") )
            ;;

        enterprise)
            local enterprise_cmds="status token audit help"
            COMPREPLY=( $(compgen -W "${enterprise_cmds}" -- "$cur") )
            ;;

        projects)
            local projects_cmds="list show register add remove discover sync health help"
            COMPREPLY=( $(compgen -W "${projects_cmds}" -- "$cur") )
            ;;

        telemetry)
            local telemetry_cmds="status enable disable stop start show help"
            COMPREPLY=( $(compgen -W "${telemetry_cmds}" -- "$cur") )
            ;;

        agent)
            local agent_cmds="list info run start help"
            COMPREPLY=( $(compgen -W "${agent_cmds}" -- "$cur") )
            ;;

        syslog)
            local syslog_cmds="test status help"
            COMPREPLY=( $(compgen -W "${syslog_cmds}" -- "$cur") )
            ;;

        claim)
            # loki claim list [--json] | loki claim --takeover <n> [--yes] (hidden command, ADR-0007 issue claims)
            if [[ "$prev" == "--takeover" ]]; then
                return 0
            fi
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--takeover --yes --json --help" -- "$cur") )
            else
                COMPREPLY=( $(compgen -W "list --takeover" -- "$cur") )
            fi
            return 0
            ;;

        cost)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --last --month --csv --detail --help" -- "$cur") )
                return 0
            fi
            ;;

        next)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--yes --dry-run --suggest --json --help" -- "$cur") )
                return 0
            fi
            ;;

        estimate)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --model --provider --help" -- "$cur") )
                return 0
            fi
            ;;

        status)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --badge --probe --follow --help" -- "$cur") )
                return 0
            fi
            ;;

        setup-skill)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--claude-code --print --project --stop-hook --settings --help" -- "$cur") )
                return 0
            fi
            ;;
        doctor)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --quiet --fix --yes --repo --requirements --help" -- "$cur") )
                return 0
            fi
            ;;

        github)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--dry-run --off --public --private --dir --help" -- "$cur") )
                return 0
            fi
            COMPREPLY=( $(compgen -W "status sync export pr publish protect setup" -- "$cur") )
            return 0
            ;;

        deploy)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--execute --destination --canary --env-file --domain --health-url --health-match --auto-rollback --dir --no-clip --allow-unanchored --help" -- "$cur") )
                return 0
            fi
            ;;

        verify)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--base --out --block-on --no-llm --json --explain --check-fresh --max-age --hosted --seal-composite --sign-deploy --sign-provenance --url --expect-sha --receipt --pubkey --require-exogenous --fast --path --diff-base --no-cache --help" -- "$cur") )
                return 0
            fi
            ;;

        chat)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--attach --tui --help" -- "$cur") )
                return 0
            fi
            ;;

        agents)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=( $(compgen -W "list new show export" -- "$cur") )
            elif [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--claude --user --help" -- "$cur") )
            fi
            return 0
            ;;

        models)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--local --json --help" -- "$cur") )
                return 0
            fi
            ;;

        setup)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--yes --check --help" -- "$cur") )
                return 0
            fi
            ;;

        route)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=( $(compgen -W "start quick" -- "$cur") )
            elif [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --provider --model --no-pr --max-cost --help" -- "$cur") )
            fi
            return 0
            ;;

        edit)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--verify --commit --dry-run --help" -- "$cur") )
                return 0
            fi
            ;;

        reset)
            local reset_cmds="all retries failed help"
            COMPREPLY=( $(compgen -W "${reset_cmds}" -- "$cur") )
            ;;

        logs)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--tail -n --all -a --follow -f --help -h" -- "$cur") )
                return 0
            fi
            ;;

        export)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--sarif --help" -- "$cur") )
                return 0
            fi
            ;;

        tour)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--live --help" -- "$cur") )
                return 0
            fi
            ;;

        wow)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--offline --dry-run --keep --provider --max-cost --help" -- "$cur") )
                return 0
            fi
            ;;

        try)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--dry-run --provider --max-cost --help" -- "$cur") )
                return 0
            fi
            ;;

        quickstart)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--dry-run --explain-match --from-preview --verify-preview --json --list-templates --template --yes --help" -- "$cur") )
                return 0
            fi
            ;;

        control)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--port --json --repo --help" -- "$cur") )
                return 0
            fi
            COMPREPLY=( $(compgen -W "open serve stop status help" -- "$cur") )
            ;;

        plan)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --verbose --spec --fast --requirements --help" -- "$cur") )
                return 0
            fi
            ;;

        issue)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--repo --start --dry-run --output --help" -- "$cur") )
                return 0
            fi
            local issue_cmds="parse view"
            COMPREPLY=( $(compgen -W "${issue_cmds}" -- "$cur") )
            ;;

        modernize)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--repo --ref --unit --mid --target --help" -- "$cur") )
                return 0
            fi
            COMPREPLY=( $(compgen -W "heal migrate unit" -- "$cur") )
            ;;

        onboard)
            if [[ "${words[2]:-}" == "pr" ]]; then
                COMPREPLY=( $(compgen -W "--dry-run --help" -- "$cur") )
                return 0
            fi
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--depth --format --output --stdout --update --help" -- "$cur") )
                return 0
            fi
            if [[ "$cword" -eq 2 && "$cur" != -* && "$cur" == p* ]]; then
                COMPREPLY=( $(compgen -W "pr" -- "$cur") )
                return 0
            fi
            if [[ "$prev" == "--depth" ]]; then
                COMPREPLY=( $(compgen -W "1 2 3" -- "$cur") )
                return 0
            fi
            if [[ "$prev" == "--format" ]]; then
                COMPREPLY=( $(compgen -W "markdown json yaml" -- "$cur") )
                return 0
            fi
            _filedir -d
            ;;

        report)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --since --efficiency --help" -- "$cur") )
                return 0
            fi
            COMPREPLY=( $(compgen -W "session metrics cost kpis export share dogfood release-notes" -- "$cur") )
            return 0
            ;;

        verify-pr)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--out --json --help" -- "$cur") )
                return 0
            fi
            ;;

        undo)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--list --plan --dry-run --help" -- "$cur") )
                return 0
            fi
            ;;

        metrics)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--json --last --save --share --public --help" -- "$cur") )
                return 0
            fi
            local metrics_cmds="prometheus"
            COMPREPLY=( $(compgen -W "${metrics_cmds}" -- "$cur") )
            ;;

        watch)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--once --interval --no-auto-start --debounce --help" -- "$cur") )
                return 0
            fi
            # Default to file completion for PRD files
            COMPREPLY=( $(compgen -f -- "$cur") )
            ;;

        share)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--public --private --format --help" -- "$cur") )
                return 0
            fi
            if [[ "$prev" == "--format" ]]; then
                COMPREPLY=( $(compgen -W "text markdown html" -- "$cur") )
                return 0
            fi
            ;;

        proof)
            if [[ "$cur" == -* ]]; then
                COMPREPLY=( $(compgen -W "--yes --public --private --hosted --dry-run --out --help" -- "$cur") )
                return 0
            fi
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=( $(compgen -W "list show open share badge md bundle" -- "$cur") )
                return 0
            fi
            ;;

        monitor)
            # Complete with directories
            _filedir -d
            ;;

        version)
            COMPREPLY=( $(compgen -W "--json --help" -- "$cur") )
            ;;

        completions)
            COMPREPLY=( $(compgen -W "bash zsh install" -- "$cur") )
            ;;

        context|ctx)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=( $(compgen -W "show files tools add clear help" -- "$cur") )
                return 0
            fi
            if [[ "${words[2]}" == "add" ]]; then
                COMPREPLY=( $(compgen -f -- "$cur") )
                return 0
            fi
            ;;

        code)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=( $(compgen -W "overview symbols deps hotspots diff help" -- "$cur") )
                return 0
            fi
            case "${words[2]}" in
                overview)
                    if [[ "$cur" == -* ]]; then
                        COMPREPLY=( $(compgen -W "--silent" -- "$cur") )
                        return 0
                    fi
                    _filedir -d
                    ;;
                deps)
                    COMPREPLY=( $(compgen -f -- "$cur") )
                    ;;
                hotspots)
                    if [[ "$cur" == -* ]]; then
                        COMPREPLY=( $(compgen -W "--top" -- "$cur") )
                        return 0
                    fi
                    ;;
                symbols)
                    ;;
            esac
            ;;
    esac
}

# NOTE: Removed '-o nospace'. Added '-o filenames' to handle paths correctly.
complete -o bashdefault -o default -o filenames -F _loki_completion loki
