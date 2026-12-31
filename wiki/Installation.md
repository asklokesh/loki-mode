# Installation

Complete installation guide for Loki Mode.

---

## Prerequisites

Before installing Loki Mode, ensure you have:

- **Node.js 20+** (for npm installation)
- **Git** (for version control and worktrees)
- **Claude Code CLI** (or alternative provider CLI)

---

## Installation Methods

### npm (Recommended)

```bash
npm install -g loki-mode
```

Verify installation:
```bash
loki --version
```

### Homebrew (macOS/Linux)

```bash
brew tap asklokesh/tap
brew install loki-mode
```

### Docker

```bash
docker pull asklokesh/loki-mode
docker run -it asklokesh/loki-mode --version
```

### From Source

```bash
git clone https://github.com/asklokesh/loki-mode.git
cd loki-mode
npm link
```

---

## Provider Setup

### Claude Code (Recommended)

Claude Code provides full feature support.

```bash
# Install Claude Code CLI
npm install -g @anthropic-ai/claude-code

# Authenticate
claude auth login
```

### opencode (any model, including OpenRouter)

opencode runs sequentially and reaches 75+ model providers.

```bash
# Install opencode
npm install -g opencode-ai

# OpenRouter: export the key (or run `opencode auth login` and pick OpenRouter)
export OPENROUTER_API_KEY=sk-or-...
loki start ./prd.md --provider opencode --model openrouter/deepseek/deepseek-v3.2
```

cline and aider are no longer supported; selecting one exits 2 with a line naming the ones Loki supports.

---

## Verify Installation

Run these commands to verify everything is working:

```bash
# Check Loki Mode version
loki --version

# Check provider availability
loki provider list

# View help
loki --help
```

---

## Post-Installation

### Create Your First Spec

A spec can be a PRD markdown file, a GitHub issue, or a YAML feature brief. The simplest is a markdown PRD. Create a file called `my-prd.md`:

```markdown
# My Application

## Overview
Build a simple todo application.

## Requirements
- [ ] Add/edit/delete todos
- [ ] Mark todos as complete
- [ ] Persist data in localStorage

## Tech Stack
- React 18
- TypeScript
- TailwindCSS
```

### Run Loki Mode

```bash
# Start with your spec (PRD markdown file)
loki start ./my-prd.md

# Or use a GitHub issue as the spec
# loki start 123

# Monitor progress
loki status
loki status --follow
```

---

## Troubleshooting

### Command Not Found

If `loki` command is not found:

```bash
# npm global path
npm config get prefix

# Add to PATH (add to ~/.zshrc or ~/.bashrc)
export PATH="$PATH:$(npm config get prefix)/bin"
source ~/.zshrc
```

### Permission Errors

If you get EACCES errors during npm install:

```bash
# Fix npm permissions
mkdir -p ~/.npm-global
npm config set prefix '~/.npm-global'
echo 'export PATH=~/.npm-global/bin:$PATH' >> ~/.zshrc
source ~/.zshrc

# Reinstall
npm install -g loki-mode
```

---

## Updating

### npm

```bash
npm update -g loki-mode
```

### Homebrew

```bash
brew upgrade loki-mode
```

### Docker

```bash
docker pull asklokesh/loki-mode:latest
```

### Kubernetes

`python3 -I deploy/helm/cluster.py check ...` says what blocks an install or upgrade; it changes no cluster ([README](https://github.com/asklokesh/loki-mode/blob/main/deploy/helm/README.md)). The chart has never been installed on a real cluster.

---

## Uninstalling

### npm

```bash
npm uninstall -g loki-mode
```

### Homebrew

```bash
brew uninstall loki-mode
```

### Manual Cleanup

Remove configuration and data:

```bash
# Project-level data
rm -rf .loki/

# User-level data
rm -rf ~/.loki/
rm -rf ~/.config/loki-mode/
```

---

## See Also

- [[Getting Started]] - Quick start guide
- [[Configuration]] - Configuration options
- [[Providers]] - Provider comparison
- [[Troubleshooting]] - Common issues
