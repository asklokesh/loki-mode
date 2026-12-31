# Sandbox Mode

> `loki sandbox` runs Loki in its own container. A `loki start` run is isolated with `--isolation container` instead (see [docs/network-security.md](https://github.com/asklokesh/loki-mode/blob/main/docs/network-security.md)); `loki start --sandbox` and `LOKI_SANDBOX_MODE` do not do it.

Docker-based isolation for secure execution.

---

## Overview

Sandbox mode runs Loki Mode in an isolated Docker container, providing:

- Filesystem isolation
- Network restrictions
- Resource limits
- No access to host system

Use sandbox mode for:
- Untrusted code
- CI/CD pipelines
- Shared development environments
- Compliance requirements

---

## Enabling Sandbox Mode

```bash
# A run whose sessions and checks are in containers
loki start ./prd.md --isolation container

# Or a sandbox container for this folder
loki sandbox start ./prd.md
```

`loki sandbox start` picks Docker Desktop Sandbox when available, else a Docker container, else a git worktree (no filesystem, network or process isolation). `--docker-desktop`, `--docker` and `--worktree` force one.

---

## Sandbox Commands

### Start Sandbox

```bash
loki sandbox start
```

### Stop Sandbox

```bash
loki sandbox stop
```

### Check Status

```bash
loki sandbox status
```

### View Logs

```bash
loki sandbox logs        # last 100 lines, then follows
loki sandbox logs 500
```

### Open Shell

```bash
loki sandbox shell
```

### Build Image

Build custom sandbox image:

```bash
loki sandbox build
```

### Other Commands

```bash
loki sandbox run 'npm test'      # run a command inside the sandbox
loki sandbox serve [port]        # start the project's dev server (default port 3000)
loki sandbox test [type]         # unit, integration, e2e or all
loki sandbox phase               # testing suggestions
loki sandbox expose <port>       # how to expose more ports
loki sandbox cleanup             # remove orphaned sandbox worktrees and branches
LOKI_PROMPT_INJECTION=true loki sandbox prompt 'message'
```

---

## Configuration Options

The sandbox is configured with environment variables. It does not read a `sandbox:` section from a config file.

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `LOKI_SANDBOX_IMAGE` | `loki-mode:sandbox` | Docker image |
| `LOKI_SANDBOX_MEMORY` | `4g` | Memory limit |
| `LOKI_SANDBOX_CPUS` | `2` | CPU limit |
| `LOKI_SANDBOX_PIDS` | `256` | Process limit |
| `LOKI_SANDBOX_READONLY` | `false` | Mount the project read-only |
| `LOKI_EXTRA_PORTS` | unset | More port mappings, for example `3000:3000,8080:8080` |
| `LOKI_DOCKER_MOUNTS` | unset | JSON list of credential mount presets: `gh`, `git`, `ssh`, `aws`, `azure`, `kube`, `terraform`, `gcloud`, `npm` |
| `LOKI_SANDBOX_NETWORK` | `bridge` | Network mode: `bridge`, `none`, `host` |
| `LOKI_SANDBOX_ALLOW_HOSTS` | unset | Opt-in egress allowlist, comma-separated hostnames. The sandbox joins an internal network and reaches only these hosts through a proxy sidecar; link-local (169.254/16, fe80::/10) and private (10/8, 172.16/12, 192.168/16) targets are always refused. Requires `LOKI_SANDBOX_NETWORK=bridge`. |

---

## Docker Image

### Default Image

`loki sandbox` uses the local image `loki-mode:sandbox` and builds it from `docker/Dockerfile.sandbox` when it is missing. (`docker pull asklokesh/loki-mode:latest` is the general Loki image.)

### Building Custom Image

Create `Dockerfile.custom`:

```dockerfile
FROM loki-mode:sandbox

# Add custom tools
USER root
RUN npm install -g your-tool
USER loki
```

Build and use it:

```bash
loki sandbox build
docker build -f Dockerfile.custom -t my-loki-sandbox .
LOKI_SANDBOX_IMAGE=my-loki-sandbox loki sandbox start
```

---

## Network Configuration

### Disable Network

For maximum isolation:

```bash
export LOKI_SANDBOX_NETWORK=none
```

### Allow Specific Hosts

```bash
export LOKI_SANDBOX_ALLOW_HOSTS=api.anthropic.com
loki sandbox start
```

---

## Volume Mounts

### Default Mounts

| Host Path | Container Path | Mode | Purpose |
|-----------|----------------|------|---------|
| `.` | `/workspace` | rw | Project files |
| `~/.gitconfig` | `/home/loki/.gitconfig` | ro | Git identity |
| SSH agent socket, else `~/.ssh/known_hosts` | `/ssh-agent`, else `/home/loki/.ssh/known_hosts` | ro | Git over SSH |
| `~/.config/gh` | `/home/loki/.config/gh` | ro | GitHub CLI login |

Model keys are passed as environment variables (for example `ANTHROPIC_API_KEY`).

### Adding Custom Mounts

```bash
loki sandbox start --docker --mount /path/to/data:/data:ro
```

---

## Resource Limits

```bash
export LOKI_SANDBOX_MEMORY=8g   # swap is capped at the same value
export LOKI_SANDBOX_CPUS=4
export LOKI_SANDBOX_PIDS=512
```

---

## Security Considerations

### What Sandbox Prevents

| Threat | Mitigation | Details |
|--------|------------|---------|
| Host filesystem access | Explicit mounts only | |
| Network exfiltration | Optional network disable | |
| Resource exhaustion | CPU/memory limits | |
| Privilege escalation | Non-root + no SETUID/SETGID | Runs as UID 1000, Docker capabilities dropped (v5.37.1) |

### What Sandbox Does NOT Prevent

| Limitation | Mitigation |
|------------|------------|
| AI provider data exposure | Use provider's data policies |
| Mounted volume access | Limit mounts, use read-only |
| Network to allowed hosts | Disable network if needed |

### Security Hardening (v5.36.0+)

The sandbox container applies these security measures:
- **Non-root execution**: Runs as UID 1000 (`loki`)
- **Dropped capabilities**: all dropped, then only CHOWN added back
- **No new privileges** and a seccomp profile
- **Resource limits**: CPU, memory and process count

---

## Troubleshooting

### Docker Not Found

```bash
# Install Docker
brew install docker  # macOS
apt install docker.io  # Ubuntu

# Start Docker daemon
docker info
```

### Permission Denied

```bash
# Add user to docker group
sudo usermod -aG docker $USER

# Or run with sudo
sudo loki sandbox start
```

### Container Won't Start

```bash
# Check Docker status
docker info

# Check for port conflicts
lsof -i :47822   # the sandbox's host dashboard port (LOKI_DASHBOARD_PORT)

# View container logs
loki sandbox logs
```

### Out of Memory

```bash
# Increase memory limit
export LOKI_SANDBOX_MEMORY=8g
```

---

## CI/CD Integration

### GitHub Actions

```yaml
jobs:
  loki:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Run Loki Mode in containers
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: |
          npm install -g loki-mode
          loki start ./prd.md --isolation container
```

### GitLab CI

```yaml
loki-build:
  image: docker:latest
  services:
    - docker:dind
  script:
    - npm install -g loki-mode
    - loki start ./prd.md --isolation container
```

---

## See Also

- [[Security]] - Security best practices
- [[Enterprise Features]] - Enterprise security
- [[Configuration]] - Configuration options
