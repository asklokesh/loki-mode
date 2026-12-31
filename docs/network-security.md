# Network Security

Network egress control and isolation for Loki Mode deployments.

## Overview

This guide covers network-level security controls for restricting outbound network access from Loki Mode containers and pods to only the AI API endpoints required for operation.

With `--isolation container` (or `LOKI_ISOLATION=worktree,container`) a run's
sessions are in containers whose one way out is a filtering proxy: the model's
endpoint and the package registries, and any host you list in
`LOKI_SANDBOX_ALLOW_HOSTS`. A person can also allow one host for one repository
from the run's page in the Hub, with a reason and an end, and take it back there;
it holds from the next stage of a run. The setting stays for a machine with no
Hub. Loki's own checks are then in containers with no
network. The model's login stays with the proxy where it is a header (an API key
or a setup token), so the session never holds it (Gemini CLI is the exception: its
key is inside the session). An agent other than Claude
Code always runs this way. By default Claude Code runs on the machine itself:
nothing of Loki's restricts outbound hosts, and the recipes below do it at the
infrastructure level.

A run's record says what its sessions could reach and do, in plain words: the
isolation they ran in, the network, where the model's login was, whether a
GitHub login was given, and the names of the variables passed. It never says
"unknown", and it never holds a value.

## Docker Network Isolation

### Custom Network with ICC Disabled

Create an isolated Docker network that prevents inter-container communication and restricts egress to known AI API endpoints:

```bash
# Create an isolated bridge network with ICC disabled
docker network create \
  --driver bridge \
  --opt com.docker.network.bridge.enable_icc=false \
  --subnet 172.28.0.0/16 \
  loki-isolated
```

### Blocking the Cloud Metadata Endpoint

Cloud providers expose instance metadata at `169.254.169.254`. This endpoint can leak credentials (IAM roles, service account tokens). Block it from within the container host:

```bash
# Block metadata endpoint for containers on the loki-isolated network
iptables -I DOCKER-USER -d 169.254.169.254 -j DROP
```

### Allowing Only AI API Endpoints

Restrict outbound traffic to only the AI provider API endpoints that Loki Mode requires:

```bash
# Allow DNS resolution
iptables -A DOCKER-USER -p udp --dport 53 -j ACCEPT
iptables -A DOCKER-USER -p tcp --dport 53 -j ACCEPT

# Allow HTTPS to AI API endpoints only
# Anthropic (Claude)
iptables -A DOCKER-USER -d api.anthropic.com -p tcp --dport 443 -j ACCEPT
# Add one rule per endpoint your chosen provider actually calls. opencode is
# model-agnostic, so its endpoint depends on your config (for OpenRouter:
# openrouter.ai). Do not add an allowlist entry for a provider you are not running.

# Drop all other outbound traffic from the isolated network
iptables -A DOCKER-USER -s 172.28.0.0/16 -j DROP
```

### Docker Compose Example

```yaml
version: "3.8"

services:
  loki:
    image: asklokesh/loki-mode:latest
    networks:
      - loki-isolated
    environment:
      - ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY}
    security_opt:
      - no-new-privileges:true
    read_only: true
    tmpfs:
      - /tmp
    volumes:
      - ./workspace:/workspace

networks:
  loki-isolated:
    external: true # the network created above; its subnet is what the iptables rules match
```

Note: Docker DNS-based iptables rules resolve at rule creation time. If provider IPs change, rules must be refreshed. For production use, consider a forward proxy (e.g., Squid, Envoy) with domain-based allowlisting instead of raw iptables.

## Kubernetes NetworkPolicy

### Egress-Restricted NetworkPolicy

The following `NetworkPolicy` limits pod egress to TCP 443 and DNS, on any host. It does not limit which hosts are reached:

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: loki-egress-policy
  namespace: loki
spec:
  podSelector:
    matchLabels:
      app: loki-mode
  policyTypes:
    - Egress
  egress:
    # Allow DNS resolution
    - to: []
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
    # Allow HTTPS (any host)
    - to: []
      ports:
        - protocol: TCP
          port: 443
```

Important: Standard Kubernetes `NetworkPolicy` only supports IP-based rules, not domain names. To enforce domain-level egress control, use one of these approaches:

- **Cilium**: Supports `CiliumNetworkPolicy` with FQDN-based egress rules
- **Calico Enterprise**: Supports DNS-based network policies
- **Egress Gateway**: Route traffic through a proxy that enforces domain allowlists

### Pod Security Context

Run Loki Mode pods with a restrictive security context:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: loki-worker
  namespace: loki
  labels:
    app: loki-mode
spec:
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: loki
      image: asklokesh/loki-mode:latest
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities:
          drop:
            - ALL
      volumeMounts:
        - name: workspace
          mountPath: /workspace
        - name: tmp
          mountPath: /tmp
      env:
        - name: ANTHROPIC_API_KEY
          valueFrom:
            secretKeyRef:
              name: loki-secrets
              key: anthropic-api-key
  volumes:
    - name: workspace
      emptyDir: {}
    - name: tmp
      emptyDir:
        medium: Memory
        sizeLimit: 256Mi
```

## TLS/HTTPS for Dashboard

The Control Plane (`loki dashboard`, `loki control serve`, default port 47821) serves plain HTTP on loopback. `LOKI_TLS_CERT`, `LOKI_TLS_KEY`, `--tls-cert` and `--tls-key` belonged to the removed classic dashboard server (#677); the flags now exit with code 2 and name the replacement. To serve it over HTTPS, set `LOKI_CONTROL_TLS_CERT` and `LOKI_CONTROL_TLS_KEY` on a non-loopback bind (`LOKI_CONTROL_HOST`), or put a TLS proxy (nginx, Envoy, a cloud load balancer) in front of it; either way set `LOKI_CONTROL_TOKEN`.

### Production TLS

For production deployments, use certificates from a trusted CA:

- Let's Encrypt (free, automated)
- AWS Certificate Manager
- Your organization's internal CA

## Best Practices

### Security Checklist

- Put a TLS proxy in front of the dashboard in production
- Use network policies to restrict egress to AI API endpoints only
- Block cloud metadata endpoint (169.254.169.254)
- Run containers with read-only root filesystem
- Use non-root user (UID 1000)
- Drop all capabilities
- Enable seccomp profile
- Use separate networks for different security zones
- Monitor network traffic for anomalies

### Production Deployment

1. Terminate TLS with valid certificates at a proxy in front of the Control Plane
2. Configure network policies or iptables rules
3. Use a reverse proxy (nginx, Envoy) for additional security headers
4. Review the Hub's actions (`GET /v1/audit`) and each run's event log (`.loki/runs/<id>/events.jsonl`)
5. Monitor `/v1/metrics` for run counts, verdicts and cost (it does not report network traffic)

## Troubleshooting

### Connection to AI API Fails

```bash
# Check network policy
kubectl describe networkpolicy loki-egress-policy

# Test DNS resolution
kubectl exec -it loki-pod -- nslookup api.anthropic.com

# Check iptables rules
sudo iptables -L DOCKER-USER -n -v
```

### Dashboard HTTPS Not Working

```bash
# Verify certificate files exist and are readable
ls -la /path/to/cert.pem /path/to/key.pem

# Check certificate validity
openssl x509 -in cert.pem -text -noout

# Verify the proxy serves the Control Plane over HTTPS
curl -k https://<proxy-host>/health
```

## Which model endpoints code may go to

An organisation's admin can list the hosts its code may be sent to. From the first host on, a run to any other endpoint does not start and says so in one line. With no list, a run goes to whatever endpoint it names.

```bash
loki enterprise endpoint acme --add llm.example.com:8443      # only this port; without a port, every port
loki enterprise endpoint acme --add api.anthropic.com
loki enterprise endpoint acme --add '*.models.example.com'    # every host under this name
loki enterprise endpoint acme                                 # what is listed
```

Or on the Hub: Organisation, Allowed endpoints, or `GET` and `PUT /v1/org/endpoints` (`{"host": "...", "allowed": true}`). Every change is in the audit log.

- A run asks the Hub for the list when it starts. The build sessions, the checking sessions and Loki's own judge calls of that run are all held to it. When you list only your own model, the judge calls that go to Claude are not made, and what they would have settled is read by rules instead.
- It covers runs on every provider, Loki's own loop included, Ask in the Hub, `loki verify-pr respond` (`loki address`) and `loki issues run`, with or without `--triage`. Those two ask for the list before their first model call and stop with one line when the model's endpoint is not on it. A plain `loki verify-pr` calls no model.
- The last list the Hub gave is kept on the machine for each repository. When the Hub is away, or refuses the token, that list holds. With `LOKI_ENTERPRISE=true` and a Hub named in `LOKI_CONTROL_URL`, a run also does not start when no list was ever read.
- Every receipt names the endpoint its code went to.
- This holds people who use Loki as it is installed. It is not a firewall: close the network as well where it matters.

### A model of your own

Loki's own loop reaches any endpoint that speaks the common chat API, in a container that can reach that endpoint and the package registries, with no agent program installed ([coding-agents.md](coding-agents.md)):

```bash
OPENAI_BASE_URL=https://llm.example.com:8443/v1 OPENAI_API_KEY="$OWN_LLM_KEY" loki start --provider loki --model coder owner/repo#123
```

opencode does it too. Name the endpoint in your own `~/.config/opencode/opencode.json` and start with it:

```json
{ "provider": { "own": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "https://llm.example.com:8443/v1", "apiKey": "{env:OWN_LLM_KEY}" }, "models": { "coder": {} } } } }
```

```bash
LOKI_OPENCODE_MODEL=own/coder loki start --provider opencode owner/repo#123
```

The separate session that proves a change runs with Claude Code only. When a session on your own model checks a change, such as the test writer `LOKI_E10_WALL=1` turns on, the receipt says "checker model not calibrated" until that model has a held-out count. Try it on at least 60 wrong changes it has not seen, count how many read VERIFIED, and record it:

```bash
loki enterprise endpoint acme --checker own/coder --wrong 60 --verified 0 --source https://example.com/our-count
```

The count is your own statement. It is kept with who recorded it and where it can be read, and it holds for one version of the label definitions.

## See Also

- [Authentication Guide](authentication.md) - owner token, sign-in through an identity provider, and scoped API tokens
- [Authorization Guide](authorization.md) - roles and scopes
- [Audit Logging](audit-logging.md) - Security event tracking
- [Enterprise Features](../wiki/Enterprise-Features.md) - Complete enterprise guide
