# Loki Mode Documentation

**The flagship product of [Autonomi](https://www.autonomi.dev/) -- an autonomous, spec-driven build system with a built-in trust layer. It does not call work done until it is verified: verify checks, an agent-independent proof, cross-review where the risk tier calls for it, and the seal all have to clear before a run is labelled VERIFIED. Providers: Claude Code (CLI or Anthropic Agent SDK) and opencode (any model, including OpenRouter).**

> Spec-driven: turn a spec -- a PRD, GitHub issue, YAML feature file, or any natural-language brief -- into a fully deployed, production-ready application, with verification built in so "done" means verified, not just attempted.

---

## Quick start (Loki 10 engine)

```bash
bun install -g loki-mode        # or: npm install -g loki-mode
loki doctor                     # checks your setup, names any blocker
loki "fix the login redirect loop" --no-pr
loki owner/repo#123             # an issue to a pull request, with a signed receipt
loki verify                     # re-check the newest receipt
```

`loki start owner/repo#N` and `loki owner/repo#N` both run the Loki 10 engine; the legacy engine was removed. Everything in Loki Mode is free: there are no paid editions. Guide: [docs/v10/GUIDE.md](https://github.com/asklokesh/loki-mode/blob/main/docs/v10/GUIDE.md).

---

## What is Loki Mode?

Loki Mode is a free, source-available autonomous coding agent that:

- **Built-in trust layer (verified completion)** - Does not call work done until it is verified: verify checks, an agent-independent proof, cross-review where the risk tier calls for it, and the seal all have to clear before a run is labelled VERIFIED
- **Spec-driven development** - Any spec (PRD, GitHub issue, OpenAPI/YAML doc, or one-line brief) drives the build end to end
- **Executes complete SDLC phases** - From requirements to deployment
- **Manages multiple AI agents** - Parallel execution across git worktrees
- **Providers** - Claude Code (Tier 1, CLI or Anthropic Agent SDK), opencode (model-agnostic, OpenRouter), and Codex and Gemini CLI (in a container, limited: no case has been run on either yet). cline and aider were removed.
- **MCP server** - 42 tools (`loki_memory_redact` is listed but refused unless `LOKI_MANAGED_AGENTS` and `LOKI_MANAGED_MEMORY` are true) plus 3 resources and 2 prompts for integration with MCP-aware clients. Launch with `loki mcp`.
- **Learns across projects** - Cross-project memory improves over time
- **Provides enterprise controls** - Authentication, audit logging, sandboxing

---

## Quick Links

| Section | Description |
|---------|-------------|
| [[Getting Started]] | Install and run your first session |
| [[CLI Reference]] | Complete command documentation |
| [[API Reference]] | REST API and WebSocket endpoints |
| [[Dashboard]] | Dark-themed web dashboard |
| [[Configuration]] | Config files and options |
| [[Environment Variables]] | All environment variables |
| [[Security]] | Security hardening and best practices |
| [[Enterprise Features]] | Auth, audit, registry, sandbox |

---

## Key Features

### For Individuals & Startups

- **Zero Configuration** - Works out of the box with sensible defaults
- **Spec to Production** - Provide a spec (PRD markdown, GitHub issue, YAML brief), Loki handles the rest
- **Model choice** - runs on Claude, or on any OpenRouter or local model through opencode
- **LSP Grounding** - First-class agent tools for symbol verification via `loki mcp lsp` (`loki-ts/src/mcp/lsp.ts`, v7.7.0+; pyright, typescript-language-server, gopls, rust-analyzer, jdtls; lsp_get_diagnostics regression fully fixed v7.7.14)
- **Cross-Project Learning** - AI improves from every session
- **Dark Dashboard** - Vercel/Linear-inspired dark theme with sidebar navigation (replaces the deprecated VS Code extension as of v7.2.0)

### Run checks (Loki 10)

- **Run checks** - Each Loki 10 run goes through verify checks (tests, static checks of changed files, full suite, secret scan on high risk), the proof road (an agent-independent proof), cross-review of the committed diff where the risk tier calls for it, and the seal that decides the label; see `skills/quality-gates.md`

### Enterprise controls (free, opt-in; legacy engine)

- **Token Authentication** - Secure API access with scoped tokens
- **Audit Logging** - JSONL audit trails; Loki holds no security certification
- **Docker Sandbox** - Isolated secure execution environment
- **Project Registry** - Multi-project orchestration
- **Staged Autonomy** - Approval gates for sensitive operations
- **Guided First Build** - `loki quickstart`: four questions to a running build, with the real cost estimate shown before any spend, and a consent-gated Claude Code install offer when no provider is found (v7.29.0)
- **Anthropic Agent SDK route** - Opt-in, default-off claude-binary-free path: the RARV loop on `@anthropic-ai/claude-agent-sdk` and judges on the raw SDK, behind the single switch `LOKI_SDK_MODE` (`off`/`judges`/`full`). Unset is byte-identical to the claude-CLI route (v8.0.0)
- **Harness intelligence** - Prompt-cache discipline (stable prefix / volatile tail at an explicit cache breakpoint) and hill-climbable goal scoring (flags a goal with no measurable success condition; advisory only) (v8.0.0)
- **Security Hardening** - Path traversal, XSS, injection, and memory leak protections
- **Dashboard TLS** - The Control Plane has no TLS of its own; put a TLS proxy in front of it
- **Sign-in through an identity provider** - OIDC or SAML, with roles from its groups and SCIM provisioning
- **Roles and scoped tokens** - Owner, admin, operator, member and viewer roles with scoped API tokens on the Control Plane
- **Prometheus Metrics** - OpenMetrics /v1/metrics endpoint for monitoring
- **Branch Protection** - Agent sessions auto-create feature branches with PRs
- **Log Integrity** - SHA-256 chain-hashed audit entries, detecting corruption and truncation (not tamper-proof against a writer who can recompute the chain: `docs/AUDIT-CHAIN-THREAT-MODEL.md`) (cross-file chain verification fixed v7.7.15: new `verify_all_logs()` walks rotated daily logs in mtime order; previously verify_log_integrity false-negatived on any file beyond the first-ever)
- **Context Window Tracking** - Real-time gauge, timeline, and per-agent breakdown of context usage
- **Needs you** - What waits on a person, at `GET /v1/work?bucket=needs`; the configurable triggers of the removed classic server are gone

---

## Architecture Overview

```
+------------------+     +------------------+     +------------------+
| Spec (PRD/Issue/ | --> |   Loki Mode      | --> |   Deployed App   |
| YAML brief)      |     |                  |     |                  |
+------------------+     +------------------+     +------------------+
                               |
         +-----------+-------------+
         |                         |
    +---------+              +----------+
    | Claude  |              | opencode |
    |(Tier 1) |              |(any model)|
    +---------+              +----------+
         |
    +----+----+----+----+
    |    |    |    |    |
   Agent Agent Agent Agent (Parallel Execution)
```

---

## Distribution Channels

| Channel | Command |
|---------|---------|
| **npm** | `npm install -g loki-mode` |
| **Homebrew** | `brew install asklokesh/tap/loki-mode` |
| **Docker** | `docker pull asklokesh/loki-mode` |

---

## Version History

Current Version: **13.69.1** ([CHANGELOG](https://github.com/asklokesh/loki-mode/blob/main/CHANGELOG.md))

See [[Changelog]] for detailed release notes.

---

## Support

- **GitHub Issues**: [Report bugs or request features](https://github.com/asklokesh/loki-mode/issues)
- **Discussions**: [Community Q&A](https://github.com/asklokesh/loki-mode/discussions)

---

*Wiki pages that describe the legacy engine say so at the top.*
