{{/*
Expand the name of the chart.
*/}}
{{- define "autonomi.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to
this (by the DNS naming spec). If release name contains chart name it will
be used as a full name.
*/}}
{{- define "autonomi.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "autonomi.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "autonomi.labels" -}}
helm.sh/chart: {{ include "autonomi.chart" . }}
{{ include "autonomi.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "autonomi.selectorLabels" -}}
app.kubernetes.io/name: {{ include "autonomi.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Control plane selector labels
*/}}
{{- define "autonomi.controlplane.selectorLabels" -}}
{{ include "autonomi.selectorLabels" . }}
app.kubernetes.io/component: controlplane
{{- end }}

{{/*
Worker selector labels
*/}}
{{- define "autonomi.worker.selectorLabels" -}}
{{ include "autonomi.selectorLabels" . }}
app.kubernetes.io/component: worker
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "autonomi.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "autonomi.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Return the container image reference
*/}}
{{/*
Reads of the values added for the install profiles. A values file that was
valid before they existed could hold the same key with another type
(`profile: prod`, `airgap: true`, `config.airgap: "yes"`, `worker.enabled:
"true"`). Such a key was ignored then and is ignored now: only a real boolean
turns a switch on or off, and only a string is read as a string.
  autonomi.on  (list .Values "a" "b") -> "true" when .Values.a.b is boolean true, else ""
  autonomi.str (list .Values "a" "b") -> .Values.a.b when it is a string, else ""
*/}}
{{- define "autonomi.on" -}}
{{- $v := index . 0 -}}
{{- range $k := rest . -}}{{- if kindIs "map" $v -}}{{- $v = get $v $k -}}{{- else -}}{{- $v = "" -}}{{- end -}}{{- end -}}
{{- if and (kindIs "bool" $v) $v -}}true{{- end -}}
{{- end }}
{{- define "autonomi.str" -}}
{{- $v := index . 0 -}}
{{- range $k := rest . -}}{{- if kindIs "map" $v -}}{{- $v = get $v $k -}}{{- else -}}{{- $v = "" -}}{{- end -}}{{- end -}}
{{- if kindIs "string" $v -}}{{- $v -}}{{- end -}}
{{- end }}

{{- define "autonomi.image" -}}
{{- $digest := include "autonomi.str" (list .Values "image" "digest") -}}
{{- if regexMatch "^sha256:[a-f0-9]{64}$" $digest -}}
{{- printf "%s@%s" .Values.image.repository $digest }}
{{- else -}}
{{- $tag := default .Chart.AppVersion .Values.image.tag -}}
{{- printf "%s:%s" .Values.image.repository $tag }}
{{- end }}
{{- end }}

{{/*
Image of the `helm test` probe pod. tests.image defaults to the reference that
was hard-coded here before, so a default render is unchanged.
*/}}
{{- define "autonomi.testImage" -}}
{{- include "autonomi.str" (list .Values "tests" "image") | default "curlimages/curl:8.11.1" }}
{{- end }}

{{/*
Worker mode as rendered: the configured worker.mode, or "none" when
worker.enabled is false (a Control Plane only install: no Job, Deployment,
ScaledJob, HPA, worker Service, worker PDB, worker NetworkPolicy or
/workspace claim). worker.enabled defaults to true, so nothing changes unless
it is set to false.
*/}}
{{- define "autonomi.workerMode" -}}
{{- $on := get .Values.worker "enabled" -}}
{{- if and (kindIs "bool" $on) (not $on) }}none{{ else }}{{ .Values.worker.mode }}{{ end }}
{{- end }}

{{/* A worker-only release has no local Hub, token, test hook or storage. */}}
{{- define "autonomi.workerOnly" -}}
{{- include "autonomi.on" (list .Values "profile" "workerOnly") -}}
{{- end }}

{{- define "autonomi.hubQueueUrl" -}}
{{- if .Values.worker.privateServices -}}
{{- printf "https://%s.%s.svc.cluster.local" .Values.worker.privateServices.hub .Release.Namespace -}}
{{- else if include "autonomi.workerOnly" . -}}
{{- trimSuffix "/" (include "autonomi.str" (list .Values "worker" "hubQueue" "externalUrl")) -}}
{{- else -}}
{{- printf "http://%s-controlplane:%v" (include "autonomi.fullname" .) .Values.service.port -}}
{{- end -}}
{{- end }}

{{- define "autonomi.workerOnly.preflight" -}}
{{- $q := .Values.worker.hubQueue }}
{{- $mode := include "autonomi.workerMode" . }}
{{- if or (not (has $mode (list "deployment" "serverless"))) (not (include "autonomi.on" (list $q "enabled"))) (not (include "autonomi.on" (list $q "anyRepo"))) .Values.queue.command .Values.queue.extraEnv }}
{{- fail "profile.workerOnly uses loki queue work in deployment or serverless mode, with worker.hubQueue.enabled and anyRepo true and no custom queue command or environment." }}
{{- end }}
{{- $url := include "autonomi.hubQueueUrl" . }}
{{- $port := trimPrefix ":" (regexFind ":[0-9]+$" $url) }}
{{- if or (not (regexMatch `^https://([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(:[1-9][0-9]{0,4})?$` $url)) (gt (int $port) 65535) }}
{{- fail "worker.hubQueue.externalUrl must be an HTTPS origin with a DNS host and optional port, without credentials, path, query or fragment." }}
{{- end }}
{{- $keda := or (eq $mode "serverless") .Values.keda.enabled }}
{{- if eq $mode "deployment" }}
{{- $hpa := .Values.worker.autoscaling }}
{{- if $keda }}
{{- if gt (int .Values.keda.minReplicaCount) (int .Values.keda.maxReplicaCount) }}
{{- fail "profile.workerOnly requires keda.minReplicaCount <= keda.maxReplicaCount." }}
{{- end }}
{{- else if $hpa.enabled }}
{{- if or (lt (int $hpa.minReplicas) 1) (gt (int $hpa.minReplicas) (int $hpa.maxReplicas)) }}
{{- fail "profile.workerOnly needs 1 <= worker.autoscaling.minReplicas <= maxReplicas. CPU and memory cannot wake a zero-worker fleet." }}
{{- end }}
{{- else if lt (int .Values.worker.replicas) 1 }}
{{- fail "profile.workerOnly needs worker.replicas >= 1 for a static Deployment. Use queue-driven KEDA for scale to zero." }}
{{- end }}
{{- end }}
{{- $refs := list "tokenSecret" }}
{{- if $keda }}
{{- if or (not (include "autonomi.on" (list $q "scaleOnQueued"))) .Values.keda.triggers (ne (toString $q.queuedPerWorker) "1") }}
{{- fail "profile.workerOnly with KEDA needs scaleOnQueued=true, queuedPerWorker=1 and no additional keda.triggers." }}
{{- end }}
{{- $refs = append $refs "statsTokenSecret" }}
{{- end }}
{{- range $ref := $refs }}
{{- $name := include "autonomi.str" (list $q $ref "name") }}
{{- $key := include "autonomi.str" (list $q $ref "key") }}
{{- if or (not (regexMatch `^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$` $name)) (not (regexMatch `^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$` $key)) (gt (len $name) 253) (gt (len $key) 253) }}
{{- fail (printf "worker.hubQueue.%s requires an existing Secret name and key for a scoped token." $ref) }}
{{- end }}
{{- end }}
{{- if and $keda (eq $q.statsTokenSecret.name $q.tokenSecret.name) }}
{{- fail "worker.hubQueue.statsTokenSecret must be separate from the worker token Secret." }}
{{- end }}
{{- if or (include "autonomi.on" (list .Values "profile" "enterprise")) (include "autonomi.controlDbSecret" .) .Values.persistence.controlDb.enabled .Values.persistence.auditLogs.enabled .Values.receiver.enabled .Values.ingress.enabled .Values.observability.serviceMonitor.enabled (include "autonomi.on" (list .Values "jobs" "wake" "enabled")) }}
{{- fail "profile.workerOnly is a separate release. Use values-worker-only.yaml without Hub profiles, storage, ingress, receiver, monitor or wake jobs." }}
{{- end }}
{{- if or .Values.security.rbac.enabled (include "autonomi.boxes.on" .) (not .Values.serviceAccount.create) .Values.serviceAccount.name .Values.serviceAccount.annotations }}
{{- fail "profile.workerOnly needs its own chart-created service account, no annotations, no RBAC and no boxes." }}
{{- end }}
{{- $container := .Values.security.containerSecurityContext }}
{{- if or (not (include "autonomi.on" (list .Values.security.podSecurityContext "runAsNonRoot"))) (and (hasKey $container "runAsNonRoot") (not $container.runAsNonRoot)) $container.privileged (ne $container.allowPrivilegeEscalation false) $container.capabilities.add (not (has "ALL" $container.capabilities.drop)) }}
{{- fail "profile.workerOnly requires non-root workers with privilege escalation disabled and all capabilities dropped." }}
{{- end }}
{{- $private := hasKey .Values.worker "privateServices" }}
{{- if $private }}
{{- $services := .Values.worker.privateServices }}
{{- if or (not (kindIs "map" $services)) (ne (len $services) 3) (not (include "autonomi.on" (list .Values "config" "airgap"))) .Values.config.otelEndpoint (ne .Values.config.provider "claude") $q.externalUrl .Values.security.networkPolicy.workerEgress }}
{{- fail "worker.privateServices requires hub, git and model Services, config.airgap=true and config.provider=claude. Leave externalUrl, workerEgress and otelEndpoint empty." }}
{{- end }}
{{- $names := dict }}
{{- range $key := list "hub" "git" "model" }}
{{- $name := include "autonomi.str" (list $services $key) }}
{{- if or (not (regexMatch `^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$` $name)) (hasKey $names $name) }}
{{- fail "worker.privateServices requires three distinct local Service names." }}
{{- end }}
{{- $_ := set $names $name true }}
{{- end }}
{{- end }}
{{- if or (not (include "autonomi.on" (list .Values "security" "networkPolicy" "enabled"))) (not (kindIs "slice" .Values.security.networkPolicy.workerEgress)) (and (not $private) (empty .Values.security.networkPolicy.workerEgress)) }}
{{- fail "profile.workerOnly requires NetworkPolicy and explicit security.networkPolicy.workerEgress rules for DNS, the Hub, source control and model access." }}
{{- end }}
{{- range $rule := .Values.security.networkPolicy.workerEgress }}
{{- if or (not (kindIs "map" $rule)) (and (not (hasKey $rule "clusterDNS")) (or (not (kindIs "slice" $rule.to)) (not $rule.to))) }}
{{- fail "Each workerEgress rule in profile.workerOnly must name a destination in to." }}
{{- end }}
{{- end }}
{{- range $k, $v := .Values.secrets }}
{{- if and $v (ne $k "controlTokenKey") }}
{{- fail "profile.workerOnly does not accept secrets.* values. Use worker.hubQueue.tokenSecret and worker.extraEnv with individual Secret key references." }}
{{- end }}
{{- end }}
{{- $credentials := list "GITHUB_TOKEN" "GH_TOKEN" "ANTHROPIC_API_KEY" "CLAUDE_CODE_OAUTH_TOKEN" "OPENAI_API_KEY" "GOOGLE_API_KEY" "GEMINI_API_KEY" }}
{{- if $private }}{{ $credentials = list "GH_ENTERPRISE_TOKEN" "ANTHROPIC_API_KEY" }}{{ end }}
{{- $seen := dict }}
{{- range $e := .Values.worker.extraEnv }}
{{- $secret := include "autonomi.str" (list $e "valueFrom" "secretKeyRef" "name") }}
{{- if or (not (has $e.name $credentials)) (hasKey $seen $e.name) (hasKey $e "value") (not $secret) (not (include "autonomi.str" (list $e "valueFrom" "secretKeyRef" "key"))) }}
{{- fail "profile.workerOnly accepts only named Git and model credentials via worker.extraEnv valueFrom.secretKeyRef, once per variable." }}
{{- end }}
{{- if or (eq $secret $q.tokenSecret.name) (and $keda (eq $secret $q.statsTokenSecret.name)) }}
{{- fail "Keep worker.extraEnv credentials separate from queue and stats token Secrets." }}
{{- end }}
{{- if and $private $e.valueFrom.secretKeyRef.optional }}
{{- fail "worker.privateServices credentials must be required Secret keys." }}
{{- end }}
{{- $_ := set $seen $e.name true }}
{{- end }}
{{- if and $private (not (hasKey $seen "ANTHROPIC_API_KEY")) }}
{{- fail "worker.privateServices requires an ANTHROPIC_API_KEY Secret reference for the model gateway." }}
{{- end }}
{{- end }}

{{/*
Install profile preflight (values-enterprise.yaml sets profile.enterprise,
values-airgap.yaml sets profile.airgap). Both default to false, and then this
renders nothing and checks nothing. When set, a profile refuses to render a
configuration that breaks what it promises, with a message naming the value.

enterprise:
  - the Control Plane token comes from an existing Secret the operator created
    (secrets.existingSecret with secrets.controlTokenFromExistingSecret=true),
    never from a value: secrets.controlToken and the provider key values must
    be empty, so no token or key is ever in the rendered manifests;
  - without controlplane.database.existingSecret, the SQLite store is persisted
    (persistence.controlDb.enabled=true) and has exactly one writer
    (controlplane.replicas=1);
  - no Ingress (ingress.enabled=false): exposure is the operator's decision;
  - the store directory (dir of config.controlDb) is not also one of
    controlplane.writableDirs (two volumes on one path; no override);
  and, each with an explicit override under profile.allow for a recorded
  exception:
  - the NetworkPolicy is on (allow.networkPolicyOff);
  - the Control Plane container has a read-only root filesystem
    (allow.writableRootFilesystem);
  - the pod runs as non-root and the container does not undo it (allow.runAsRoot);
  - the Service is not LoadBalancer (allow.loadBalancer) or NodePort
    (allow.nodePort).
airgap (on top of enterprise):
  - profile.enterprise is on too (the air-gapped file is layered on it; no
    override), and with it the NetworkPolicy;
  - config.airgap is true (allow.nonessentialTraffic);
  - every outbound host the chart passes on (config.otelEndpoint,
    workspace.initClone.repo when the init clone is on) is
    an entry of airgap.allowedHosts or below one (allow.unlistedHosts);
  - airgap.registry is set and every image the chart renders is under it and
    pinned by digest: image.digest, tests.image, and workspace.initClone.image
    when the init clone is enabled.
*/}}
{{- define "autonomi.profile.preflight" -}}
{{- if and (kindIs "map" .Values.worker.hubQueue) (hasKey .Values.worker.hubQueue "identity") }}
{{- $q := .Values.worker.hubQueue }}
{{- if or (not (include "autonomi.workerOnly" .)) (not (kindIs "map" $q.identity)) (ne (len $q.identity) 3) (not (regexMatch "^[a-f0-9]{12}$" (include "autonomi.str" (list $q "identity" "tokenId")))) }}
{{- fail "worker.hubQueue.identity requires profile.workerOnly and exactly org, region and a 12-character lowercase hex tokenId." }}
{{- end }}
{{- range $field := list "org" "region" }}
{{- if not (regexMatch "^[a-z0-9][a-z0-9-]{0,39}$" (include "autonomi.str" (list $q "identity" $field))) }}
{{- fail (printf "worker.hubQueue.identity.%s must be a lowercase Hub slug." $field) }}
{{- end }}
{{- end }}
{{- end }}
{{- if and (hasKey .Values.worker "privateServices") (not (include "autonomi.workerOnly" .)) }}
{{- fail "worker.privateServices requires a separate values-worker-only.yaml installation." }}
{{- end }}
{{- $ent := include "autonomi.on" (list .Values "profile" "enterprise") }}
{{- if include "autonomi.workerOnly" . }}
{{- include "autonomi.workerOnly.preflight" . }}
{{- else if and (kindIs "map" .Values.worker.hubQueue) (hasKey .Values.worker.hubQueue "externalUrl") }}
{{- fail "worker.hubQueue.externalUrl requires profile.workerOnly=true. Install values-worker-only.yaml as a separate release." }}
{{- end }}
{{- if include "autonomi.on" (list .Values "profile" "enterpriseHA") }}
{{- if not $ent }}
{{- fail "profile.enterpriseHA needs values-enterprise.yaml first, then values-enterprise-ha.yaml." }}
{{- end }}
{{- if or (lt (int .Values.controlplane.replicas) 2) (not (trim (include "autonomi.controlDbSecret" .))) }}
{{- fail "profile.enterpriseHA needs at least two Hubs and controlplane.database.existingSecret for a shared PostgreSQL writer." }}
{{- end }}
{{- if eq (include "autonomi.controlDbSecret" .) .Values.secrets.existingSecret }}
{{- fail "profile.enterpriseHA needs a separate database Secret and Hub token Secret." }}
{{- end }}
{{- if ne (include "autonomi.workerMode" .) "none" }}
{{- fail "profile.enterpriseHA serves independently deployed queue workers. Keep worker.enabled=false." }}
{{- end }}
{{- if not (include "autonomi.on" (list .Values "controlplane" "tenancy")) }}
{{- fail "profile.enterpriseHA needs controlplane.tenancy=true for scoped worker tokens." }}
{{- end }}
{{- /* Only /ready consults the configured writer. Keep /live independent of a database outage. */}}
{{- $port := include "autonomi.controlPort" . }}
{{- range $name, $path := dict "readiness" "/ready" "liveness" "/live" }}
{{- $probe := get $.Values.controlplane.probes $name }}
{{- if or (ne $probe.path $path) (not (has (toString (default "http" $probe.port)) (list "http" $port))) }}
{{- fail (printf "profile.enterpriseHA requires controlplane.probes.%s to check %s on the Hub's HTTP port." $name $path) }}
{{- end }}
{{- end }}
{{- /* Mirror pdb.yaml's precedence, including explicit zero. Percentages round up. */}}
{{- $budget := .Values.pdb }}
{{- $count := int64 .Values.controlplane.replicas }}
{{- $useMin := or (not (empty $budget.minAvailable)) (eq (toString $budget.minAvailable) "0") }}
{{- $limit := toString (ternary $budget.minAvailable $budget.maxUnavailable $useMin) }}
{{- if or (not (or $budget.enabled (dig "multiHub" true $budget))) (not (regexMatch "^(0|[1-9][0-9]{0,9})%?$" $limit)) }}
{{- fail "profile.enterpriseHA requires a Hub disruption budget with a count or percentage." }}
{{- end }}
{{- $n := int64 (trimSuffix "%" $limit) }}
{{- if hasSuffix "%" $limit }}
{{- if gt $n 100 }}{{ fail "profile.enterpriseHA disruption budget percentage must be at most 100%." }}{{ end }}
{{- $n = div (add (mul $n $count) 99) 100 }}
{{- end }}
{{- if or (and $useMin (or (lt $n 1) (gt $n $count))) (and (not $useMin) (ge $n $count)) }}
{{- fail "profile.enterpriseHA requires a disruption budget keeping at least one Hub available during voluntary evictions." }}
{{- end }}
{{- if or (not .Values.security.networkPolicy.enabled) (empty .Values.security.networkPolicy.ingressFrom) (empty .Values.security.networkPolicy.egress) }}
{{- fail "profile.enterpriseHA requires NetworkPolicy with explicit ingressFrom and egress. An empty list would admit every address." }}
{{- end }}
{{- end }}
{{- $air := include "autonomi.on" (list .Values "profile" "airgap") }}
{{- if and $air (not $ent) }}
{{- fail "profile.airgap needs profile.enterprise: layer values-airgap.yaml on values-enterprise.yaml (-f values-enterprise.yaml -f values-airgap.yaml). Without it egress is allow-all and a worker Job renders. There is no override." }}
{{- end }}
{{- if or $ent $air }}
{{- if not (and .Values.secrets.existingSecret .Values.secrets.controlTokenFromExistingSecret) }}
{{- fail "profile: the Control Plane token must come from an existing Secret. Create it (kubectl create secret generic <name> --from-literal=LOKI_CONTROL_TOKEN=...) and set secrets.existingSecret=<name> and secrets.controlTokenFromExistingSecret=true." }}
{{- end }}
{{- range $k := list "controlToken" "anthropicApiKey" "openaiApiKey" "googleApiKey" "slackBotToken" "slackSigningSecret" "teamsSecurityToken" "githubToken" }}
{{- if get $.Values.secrets $k }}
{{- fail (printf "profile: secrets.%s is set as a plain value, which would put it in the rendered manifests and the Helm release record. Put it in the Secret named by secrets.existingSecret and leave secrets.%s empty." $k $k) }}
{{- end }}
{{- end }}
{{- /* A literal in an env list would put the token in the manifests and, for the control token key, override the secretKeyRef. valueFrom is allowed. */}}
{{- $tokKey := upper (.Values.secrets.controlTokenKey | default "LOKI_CONTROL_TOKEN") }}
{{- range $src := list (list "controlplane.extraEnv" .Values.controlplane.extraEnv) (list "worker.extraEnv" .Values.worker.extraEnv) (list "queue.extraEnv" .Values.queue.extraEnv) (list "workspace.initClone.extraEnv" .Values.workspace.initClone.extraEnv) }}
{{- $env := index $src 1 }}
{{- if kindIs "slice" $env }}
{{- range $e := $env }}
{{- if and (kindIs "map" $e) (hasKey $e "value") }}
{{- $n := upper (toString (get $e "name")) }}
{{- if or (eq $n $tokKey) (regexMatch "(_TOKEN|_API_KEY|_SECRET|_PASSWORD|_KEY)$" $n) }}
{{- fail (printf "profile: %s sets %s with a plain value, which would put a credential in the rendered manifests. Use valueFrom.secretKeyRef to read it from a Secret." (index $src 0) (get $e "name")) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- if not (include "autonomi.controlDbSecret" .) }}
{{- if not .Values.persistence.controlDb.enabled }}
{{- fail "profile: persistence.controlDb.enabled must be true. Without it the Control Plane SQLite store lives in the pod filesystem and is lost on every restart." }}
{{- end }}
{{- if ne (int .Values.controlplane.replicas) 1 }}
{{- fail (printf "profile: controlplane.replicas must be 1, got %d. The Control Plane store is one SQLite file with a single writer; a second replica cannot share it. More than one needs controlplane.database.existingSecret." (int .Values.controlplane.replicas)) }}
{{- end }}
{{- end }}
{{- if .Values.ingress.enabled }}
{{- fail "profile: ingress.enabled must be false. The profile renders no Ingress; expose the Service through your own gateway and add it to security.networkPolicy.ingressFrom." }}
{{- end }}
{{- $storeDir := dir .Values.config.controlDb }}
{{- $wd := ternary .Values.controlplane.writableDirs (list) (kindIs "slice" .Values.controlplane.writableDirs) }}
{{- range $d := $wd }}
{{- if eq (trimSuffix "/" (toString $d)) $storeDir }}
{{- fail (printf "profile: config.controlDb is in %s, which controlplane.writableDirs also mounts as an emptyDir: the store would not be on its persistent volume (and two volumes cannot share one mountPath). Put config.controlDb in its own directory, for example /home/loki/.loki/control/control.db. There is no override." $storeDir) }}
{{- end }}
{{- end }}
{{- if and (not .Values.security.networkPolicy.enabled) (not (include "autonomi.on" (list .Values "profile" "allow" "networkPolicyOff"))) }}
{{- fail "profile: security.networkPolicy.enabled must be true. To run without the NetworkPolicy on purpose, set profile.allow.networkPolicyOff=true." }}
{{- end }}
{{- $csc := .Values.controlplane.containerSecurityContext }}
{{- $eff := ternary $csc .Values.security.containerSecurityContext (and (kindIs "map" $csc) (gt (len $csc) 0)) }}
{{- $ro := ternary (get $eff "readOnlyRootFilesystem") false (kindIs "map" $eff) }}
{{- if and (not (and (kindIs "bool" $ro) $ro)) (not (include "autonomi.on" (list .Values "profile" "allow" "writableRootFilesystem"))) }}
{{- fail "profile: the Control Plane container must have readOnlyRootFilesystem: true (controlplane.containerSecurityContext). To run it with a writable root filesystem on purpose, set profile.allow.writableRootFilesystem=true." }}
{{- end }}
{{- $podNonRoot := get .Values.security.podSecurityContext "runAsNonRoot" }}
{{- $ctrNonRoot := ternary (get $eff "runAsNonRoot") true (and (kindIs "map" $eff) (hasKey $eff "runAsNonRoot")) }}
{{- if and (not (and (kindIs "bool" $podNonRoot) $podNonRoot (kindIs "bool" $ctrNonRoot) $ctrNonRoot)) (not (include "autonomi.on" (list .Values "profile" "allow" "runAsRoot"))) }}
{{- fail "profile: security.podSecurityContext.runAsNonRoot must be true and controlplane.containerSecurityContext must not set it false. To run as root on purpose, set profile.allow.runAsRoot=true." }}
{{- end }}
{{- if and (eq (toString .Values.service.type) "LoadBalancer") (not (include "autonomi.on" (list .Values "profile" "allow" "loadBalancer"))) }}
{{- fail "profile: service.type is LoadBalancer, which exposes the Control Plane outside the cluster. Use ClusterIP and your own gateway, or set profile.allow.loadBalancer=true on purpose." }}
{{- end }}
{{- if and (eq (toString .Values.service.type) "NodePort") (not (include "autonomi.on" (list .Values "profile" "allow" "nodePort"))) }}
{{- fail "profile: service.type is NodePort, which opens the Control Plane port on every node. Use ClusterIP and your own gateway, or set profile.allow.nodePort=true on purpose." }}
{{- end }}
{{- end }}
{{- if $air }}
{{- if and (not (include "autonomi.on" (list .Values "config" "airgap"))) (not (include "autonomi.on" (list .Values "profile" "allow" "nonessentialTraffic"))) }}
{{- fail "profile.airgap: config.airgap must be true (it turns off telemetry, the update check and the Claude Code CLI's nonessential traffic). To leave that traffic on on purpose, set profile.allow.nonessentialTraffic=true." }}
{{- end }}
{{- $allowed := ternary .Values.airgap.allowedHosts (list) (and (kindIs "map" .Values.airgap) (kindIs "slice" (get .Values.airgap "allowedHosts"))) }}
{{- $urls := list (list "config.otelEndpoint" (toString .Values.config.otelEndpoint)) }}
{{- if .Values.workspace.initClone.enabled }}{{ $urls = append $urls (list "workspace.initClone.repo" (toString .Values.workspace.initClone.repo)) }}{{ end }}
{{- range $key, $service := .Values.worker.privateServices }}
{{- $urls = append $urls (list (printf "worker.privateServices.%s" $key) (printf "https://%s.%s.svc.cluster.local" $service $.Release.Namespace)) }}
{{- end }}
{{- range $u := $urls }}
{{- $url := index $u 1 }}
{{- if $url }}
{{- $host := lower (regexReplaceAll "^(?:[A-Za-z][A-Za-z0-9+.-]*://)?(?:[^@/]*@)?(\\[[^\\]]*\\]|[^/:?#]*).*$" $url "${1}") }}
{{- $ok := false }}
{{- range $a := $allowed }}{{- $a = lower (trimPrefix "." (toString $a)) }}{{- if and $a (or (eq $host $a) (hasSuffix (printf ".%s" $a) $host)) }}{{- $ok = true }}{{- end }}{{- end }}
{{- if and (not $ok) (not (include "autonomi.on" (list $.Values "profile" "allow" "unlistedHosts"))) }}
{{- fail (printf "profile.airgap: %s points at %q, which is not in airgap.allowedHosts. Add your in-network host there, or set profile.allow.unlistedHosts=true on purpose." (index $u 0) $host) }}
{{- end }}
{{- end }}
{{- end }}
{{- $reg := trimSuffix "/" (include "autonomi.str" (list .Values "airgap" "registry")) }}
{{- if not $reg }}
{{- fail "profile.airgap: airgap.registry must name your private registry (for example registry.example.internal/loki)." }}
{{- end }}
{{- if not (hasPrefix (printf "%s/" $reg) .Values.image.repository) }}
{{- fail (printf "profile.airgap: image.repository %q is not under airgap.registry %q." .Values.image.repository $reg) }}
{{- end }}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" (include "autonomi.str" (list .Values "image" "digest"))) }}
{{- fail "profile.airgap: image.digest must be the sha256:<64 hex> digest of the image in your registry (a tag can be moved; a digest cannot)." }}
{{- end }}
{{- $images := list (include "autonomi.testImage" .) }}
{{- if .Values.workspace.initClone.enabled }}{{ $images = append $images .Values.workspace.initClone.image }}{{ end }}
{{- range $img := $images }}
{{- if not (hasPrefix (printf "%s/" $reg) $img) }}
{{- fail (printf "profile.airgap: image %q is not under airgap.registry %q (tests.image, workspace.initClone.image)." $img $reg) }}
{{- end }}
{{- if not (regexMatch "@sha256:[a-f0-9]{64}$" $img) }}
{{- fail (printf "profile.airgap: image %q is not pinned by digest; use <registry>/<name>@sha256:<64 hex>." $img) }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Return the secret name to use for API keys
*/}}
{{- define "autonomi.secretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- include "autonomi.fullname" . }}
{{- end }}
{{- end }}

{{/*
Worker configuration preflight. Fails the render with an honest message on
mutually-exclusive or unknown worker settings, so a misconfiguration surfaces at
`helm template`/`helm install` time instead of as a silently-broken fleet.
Included once by each worker template; the checks are idempotent, so firing from
multiple templates is harmless (the first failing one stops the render).

  L1: unknown worker.mode -> a typo would otherwise render the control plane but
      no worker workload at all (no Job, no Deployment, no ScaledJob) with no error.
  M1: worker.autoscaling.enabled AND keda.enabled together in deployment mode ->
      a plain HPA and a KEDA-owned HPA would both target the same Deployment and
      fight over spec.replicas. Pick one.
*/}}
{{- define "autonomi.worker.preflight" -}}
{{- if not (has .Values.worker.mode (list "job" "deployment" "serverless")) }}
{{- fail (printf "worker.mode must be one of job|deployment|serverless, got %q" .Values.worker.mode) }}
{{- end }}
{{- if and (has (include "autonomi.workerMode" .) (list "deployment" "serverless")) .Values.worker.spec }}
{{- fail (printf "worker.spec applies to worker.mode=job only, and the mode is %s: those workers take their work from the Hub queue. Set worker.mode=job to run this one build, or unset worker.spec. (Before chart 0.2.0 job was the default.)" .Values.worker.mode) }}
{{- end }}
{{- if and .Values.worker.autoscaling.enabled .Values.keda.enabled }}
{{- fail "Set only one of worker.autoscaling.enabled or keda.enabled (KEDA manages its own HPA)." }}
{{- end }}
{{- if and (has (include "autonomi.workerMode" .) (list "deployment" "serverless")) (not (include "autonomi.hubQueueOn" .)) (not .Values.queue.command) }}
{{- fail (printf "worker.mode=%s takes its work from the Hub queue: set worker.hubQueue.enabled=true, or set queue.command to your own consumer." .Values.worker.mode) }}
{{- end }}
{{- if and (has (include "autonomi.workerMode" .) (list "deployment" "serverless")) .Values.workspace.initClone.enabled }}
{{- fail (printf "workspace.initClone applies to worker.mode=job only; in mode %s each item is cloned by loki queue work into an emptyDir. Set workspace.initClone.enabled=false." .Values.worker.mode) }}
{{- end }}
{{- if and (has (include "autonomi.workerMode" .) (list "deployment" "serverless")) .Values.persistence.checkpoints.existingClaim }}
{{- fail (printf "persistence.checkpoints.existingClaim applies to worker.mode=job only; in mode %s the work folder is an emptyDir and the Hub queue holds the work. Unset it." .Values.worker.mode) }}
{{- end }}
{{- end }}

{{/*
Name of the Secret that holds LOKI_CONTROL_DB (a postgres:// address), or empty
for the SQLite file.
*/}}
{{- define "autonomi.controlDbSecret" -}}
{{- include "autonomi.str" (list .Values "controlplane" "database" "existingSecret") -}}
{{- end }}

{{/*
Control-plane preflight, included once by the control-plane Deployment: more
than one replica needs the database Secret, and the database address is never
a plain value (see the comments inside).
*/}}
{{- /* The shared (ReadWriteMany) claim for files a Hub receives. Empty without a database: the SQLite claim already holds them. */}}
{{- define "autonomi.hubFilesClaim" -}}
{{- if include "autonomi.controlDbSecret" . }}{{ include "autonomi.str" (list .Values "persistence" "hubFiles" "existingClaim") }}{{ end }}
{{- end }}

{{- define "autonomi.controlplane.preflight" -}}
{{- /* #835: without a database every Hub replica opens its own SQLite store (on the persisted volume, or in its own pod filesystem when
  persistence is off), so two replicas are two Hubs with different data behind one Service. Refused whatever the profile or the volume settings. */}}
{{- if and (gt (int .Values.controlplane.replicas) 1) (not (include "autonomi.controlDbSecret" .)) }}
{{- fail (printf "controlplane.replicas above 1 needs controlplane.database.existingSecret: a SQLite file has one writer. Got controlplane.replicas=%d and no database Secret: each replica would open its own SQLite file with a single writer, so it would be a second Hub with its own data. Set controlplane.replicas=1, or create the Secret (kubectl create secret generic loki-hub-db --from-literal=LOKI_CONTROL_DB='postgres://user:password@host/database') and set controlplane.database.existingSecret=loki-hub-db." (int .Values.controlplane.replicas)) }}
{{- end }}
{{- if regexMatch "(?i)^\\s*postgres(ql)?://" (toString .Values.config.controlDb) }}
{{- fail "config.controlDb holds a database address as a plain value, which would put it in the rendered manifests and the Helm release record. Put it in a Secret under the key LOKI_CONTROL_DB and set controlplane.database.existingSecret to the Secret's name." }}
{{- end }}
{{- if kindIs "slice" .Values.controlplane.extraEnv }}
{{- range $e := .Values.controlplane.extraEnv }}
{{- if and (kindIs "map" $e) (eq (get $e "name") "LOKI_CONTROL_REQUIRE_POSTGRES") }}
{{- fail "LOKI_CONTROL_REQUIRE_POSTGRES is managed by the chart. Set controlplane.database.existingSecret instead." }}
{{- end }}
{{- if and (kindIs "map" $e) (has (get $e "name") (list "LOKI_QUEUE" "LOKI_TENANCY" "LOKI_CONTROL_TOKEN")) (include "autonomi.on" (list $.Values "profile" "enterpriseHA")) }}
{{- fail "profile.enterpriseHA manages queue, tenancy and token settings. Remove the extraEnv override." }}
{{- end }}
{{- if and (kindIs "map" $e) (eq (toString (get $e "name")) "LOKI_CONTROL_DB") }}
{{- fail "controlplane.extraEnv sets LOKI_CONTROL_DB, which the chart sets itself. For a database set controlplane.database.existingSecret; for a SQLite file set config.controlDb." }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Optional init-container that clones a git repo and seeds the spec into
/workspace before the worker runs. Renders nothing unless
workspace.initClone.enabled is true. Shared by the worker Job and the serverless
ScaledJob so the seeding behavior is identical in both. Credentials are pulled
from the secret via secretKeyRef (never inlined into args); when no
tokenSecretKey is set the clone is unauthenticated (public repos only).
*/}}
{{- define "autonomi.workspace.initContainer" -}}
{{- if .Values.workspace.initClone.enabled }}
- name: workspace-clone
  image: {{ .Values.workspace.initClone.image | quote }}
  imagePullPolicy: {{ .Values.image.pullPolicy }}
  securityContext:
    {{- toYaml .Values.security.containerSecurityContext | nindent 4 }}
  env:
    - name: LOKI_CLONE_REPO
      value: {{ .Values.workspace.initClone.repo | quote }}
    - name: LOKI_CLONE_REF
      value: {{ .Values.workspace.initClone.ref | quote }}
    - name: LOKI_CLONE_SPEC_PATH
      value: {{ .Values.workspace.initClone.specPath | quote }}
    {{- if .Values.workspace.initClone.tokenSecretKey }}
    # Git token sourced from the secret (existingSecret or values-created). The
    # key is optional in the Secret: optional=true keeps the init-container from
    # failing when no token was provided (public-repo clones).
    - name: LOKI_CLONE_TOKEN
      valueFrom:
        secretKeyRef:
          name: {{ include "autonomi.secretName" . }}
          key: {{ .Values.workspace.initClone.tokenSecretKey | quote }}
          optional: true
    {{- end }}
    {{- with .Values.workspace.initClone.extraEnv }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
  command:
    - /bin/sh
    - -ec
    - |
      # Idempotent seed: skip a finished checkout, so a Job retry that re-mounts a
      # populated durable volume resumes. The clone is made aside and its .git moved
      # in with a pending mark, so a seed that stopped half way is finished, not skipped.
      if [ -e /workspace/.git ] && [ ! -e /workspace/.git/loki-seeding ]; then
        echo "workspace-clone: /workspace already seeded, skipping"
      else
        if [ ! -e /workspace/.git ]; then
          if [ -z "$LOKI_CLONE_REPO" ]; then
            echo "workspace-clone: workspace.initClone.repo is required" >&2
            exit 1
          fi
          if [ -n "$(find /workspace -mindepth 1 -maxdepth 1 ! -name .loki-seed)" ]; then
            echo "workspace-clone: /workspace is not empty and holds no checkout" >&2
            exit 1
          fi
          url="$LOKI_CLONE_REPO"
          # Inject the token into the https URL at runtime (env, not a values arg)
          # so it never appears in the rendered manifest or process args list.
          if [ -n "$LOKI_CLONE_TOKEN" ]; then
            case "$url" in
              https://*) url="https://x-access-token:${LOKI_CLONE_TOKEN}@${url#https://}" ;;
              *) echo "workspace-clone: token set but repo is not https, ignoring token" >&2 ;;
            esac
          fi
          rm -rf /workspace/.loki-seed
          git clone --no-checkout "$url" /workspace/.loki-seed
          : > /workspace/.loki-seed/.git/loki-seeding
          mv /workspace/.loki-seed/.git /workspace/.git
        fi
        rm -rf /workspace/.loki-seed
        rm -f /workspace/.git/index.lock
        # Named outright: git refuses to discover a repository on a volume root another user owns.
        if [ -n "$LOKI_CLONE_REF" ]; then
          git --git-dir=/workspace/.git --work-tree=/workspace checkout -f "$LOKI_CLONE_REF"
        fi
        if git --git-dir=/workspace/.git --work-tree=/workspace rev-parse -q --verify HEAD >/dev/null; then
          git --git-dir=/workspace/.git --work-tree=/workspace reset -q --hard
        fi
        if [ -n "$LOKI_CLONE_SPEC_PATH" ]; then
          cp "/workspace/${LOKI_CLONE_SPEC_PATH}" /workspace/loki-spec || \
            echo "workspace-clone: specPath ${LOKI_CLONE_SPEC_PATH} not found, continuing" >&2
        fi
        rm -f /workspace/.git/loki-seeding
      fi
  volumeMounts:
    - name: workspace
      mountPath: /workspace
{{- end }}
{{- end }}

{{/*
Control Plane bind port. config.dashboardPort is a deprecated alias: when set
it wins so existing overrides keep working; otherwise config.controlPort.
*/}}
{{- define "autonomi.controlPort" -}}
{{- .Values.config.dashboardPort | default .Values.config.controlPort | int -}}
{{- end }}

{{/*
Control Plane token env entry (secretKeyRef). The Secret is either chart-made
(token from secrets.controlToken, the existing Secret, or a generated value) or
the user's existingSecret, which must hold the key secrets.controlTokenKey.
*/}}
{{- define "autonomi.controlTokenEnv" -}}
- name: LOKI_CONTROL_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "autonomi.controlTokenSecretName" . }}
      key: {{ .Values.secrets.controlTokenKey | default "LOKI_CONTROL_TOKEN" | quote }}
{{- end }}

{{/*
Secret that holds the Control Plane token: always the chart-owned
<fullname>-control-token, unless secrets.controlTokenFromExistingSecret opts in
to reading the key from the user's existingSecret.
*/}}
{{- define "autonomi.controlTokenSecretName" -}}
{{- if not (and .Values.secrets.existingSecret .Values.secrets.controlTokenFromExistingSecret) }}
{{- printf "%s-control-token" (include "autonomi.fullname" .) }}
{{- else }}
{{- include "autonomi.secretName" . }}
{{- end }}
{{- end }}

{{/*
GAP-PODS: the worker's Hub queue settings (worker.hubQueue). hubQueueOn is
"true" only when the switch is on and the worker takes queue work (deployment
or serverless mode).
*/}}
{{- define "autonomi.hubQueueOn" -}}
{{- if and .Values.worker.hubQueue .Values.worker.hubQueue.enabled (has (include "autonomi.workerMode" .) (list "deployment" "serverless")) }}true{{- end }}
{{- end }}

{{- define "autonomi.hubQueueTokenSecretName" -}}
{{- if and .Values.worker.hubQueue .Values.worker.hubQueue.tokenSecret .Values.worker.hubQueue.tokenSecret.name }}
{{- .Values.worker.hubQueue.tokenSecret.name }}
{{- else }}
{{- include "autonomi.controlTokenSecretName" . }}
{{- end }}
{{- end }}

{{- /* The KEDA stats token: worker.hubQueue.statsTokenSecret when both its name
and key are set (a token with only the Hub's queue:stats scope), else the worker
token above. */}}
{{- define "autonomi.hubQueueStatsSecretName" -}}
{{- $s := .Values.worker.hubQueue.statsTokenSecret }}
{{- if and $s $s.name $s.key }}{{ $s.name }}{{ else }}{{ include "autonomi.hubQueueTokenSecretName" . }}{{ end }}
{{- end }}

{{- define "autonomi.hubQueueStatsKey" -}}
{{- $s := .Values.worker.hubQueue.statsTokenSecret }}
{{- if and $s $s.name $s.key }}{{ $s.key }}{{ else }}{{ include "autonomi.hubQueueTokenKey" . }}{{ end }}
{{- end }}

{{- define "autonomi.hubQueueTokenKey" -}}
{{- if and .Values.worker.hubQueue .Values.worker.hubQueue.tokenSecret .Values.worker.hubQueue.tokenSecret.key }}
{{- .Values.worker.hubQueue.tokenSecret.key }}
{{- else }}
{{- .Values.secrets.controlTokenKey | default "LOKI_CONTROL_TOKEN" }}
{{- end }}
{{- end }}

{{/*
The worker's LOKI_CONTROL_TOKEN: from worker.hubQueue.tokenSecret when the Hub
queue is on and a secret is named there, else the chart's control token.
*/}}
{{- define "autonomi.workerControlTokenEnv" -}}
{{- if include "autonomi.hubQueueOn" . -}}
- name: LOKI_CONTROL_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "autonomi.hubQueueTokenSecretName" . | toYaml }}
      key: {{ include "autonomi.hubQueueTokenKey" . | quote }}
{{- else -}}
{{- include "autonomi.controlTokenEnv" . }}
{{- end }}
{{- end }}

{{/* Check the service identity in the same process and with the same credential used to lease. */}}
{{- define "autonomi.workerQueueCommand" -}}
- loki
- queue
{{- if and (include "autonomi.workerOnly" .) .Values.worker.hubQueue.identity }}
{{- with .Values.worker.hubQueue.identity }}
- work-pinned
- --expect-token-id
- {{ .tokenId | quote }}
- --expect-org
- {{ .org | quote }}
- --expect-region
- {{ .region | quote }}
{{- end }}
{{- else }}
- work
{{- end }}
{{- end }}

{{/* The worker's Hub queue switches; empty when the Hub queue is off. */}}
{{- define "autonomi.hubQueueEnv" -}}
{{- if include "autonomi.hubQueueOn" . -}}
- name: LOKI_QUEUE
  value: "control"
{{- if .Values.worker.hubQueue.anyRepo }}
- name: LOKI_QUEUE_ANY_REPO
  value: "1"
{{- end }}
{{- with .Values.worker.privateServices }}
- name: ANTHROPIC_BASE_URL
  value: {{ printf "https://%s.%s.svc.cluster.local" .model $.Release.Namespace | quote }}
- name: GH_HOST
  value: {{ printf "%s.%s.svc.cluster.local" .git $.Release.Namespace | quote }}
{{- end }}
{{- end }}
{{- end }}

{{/*
The KEDA triggers: keda.triggers as given, then, with the Hub queue on and
scaleOnQueued, a metrics-api trigger on the Hub's count of items that are queued
or being built (workers_wanted): an item keeps its worker until it is finished.
*/}}
{{- define "autonomi.kedaTriggers" -}}
{{- $t := list }}
{{- range .Values.keda.triggers }}{{- $t = append $t . }}{{- end }}
{{- if and (include "autonomi.hubQueueOn" .) .Values.worker.hubQueue.scaleOnQueued }}
{{- $url := printf "%s/v1/queue/stats" (include "autonomi.hubQueueUrl" .) }}
{{- $metric := "workers_wanted" }}
{{- if and (include "autonomi.workerOnly" .) .Values.worker.hubQueue.identity }}
{{- $id := .Values.worker.hubQueue.identity }}
{{- $url = printf "%s?org=%s&region=%s&worker=%s" $url $id.org $id.region $id.tokenId }}
{{- $metric = "regional_workers_wanted" }}
{{- end }}
{{- $t = append $t (dict "type" "metrics-api" "metadata" (dict "url" $url "valueLocation" $metric "targetValue" (toString .Values.worker.hubQueue.queuedPerWorker) "authMode" "bearer") "authenticationRef" (dict "name" (printf "%s-hub-queue" (include "autonomi.fullname" .)))) }}
{{- end }}
{{- if $t }}
{{- toYaml $t }}
{{- end }}
{{- end }}

{{/*
Boxes (boxes.enabled, default false). Everything below renders nothing and changes no default render.
*/}}
{{- define "autonomi.boxes.on" -}}
{{- if and .Values.boxes (kindIs "map" .Values.boxes) (eq (toString .Values.boxes.enabled) "true") -}}true{{- end -}}
{{- end }}

{{- define "autonomi.boxes.check" -}}
{{- if include "autonomi.boxes.on" . -}}
{{- if and (not .Values.boxes.runtimeClassName) (not .Values.boxes.allowContainerLevel) -}}
{{- fail "boxes.enabled needs boxes.runtimeClassName (a sandboxed runtime class such as gvisor or kata), or boxes.allowContainerLevel=true to accept plain container isolation." -}}
{{- end -}}
{{- end -}}
{{- end }}

{{- define "autonomi.boxes.namespace" -}}
{{- default (printf "%s-boxes" .Release.Namespace) .Values.boxes.namespace -}}
{{- end }}

{{- define "autonomi.boxes.installId" -}}
{{- default (printf "%s/%s" .Release.Namespace .Release.Name | sha256sum | trunc 12) .Values.boxes.installId -}}
{{- end }}

{{- define "autonomi.boxes.sandboxGroup" -}}
{{- index (splitList "/" .Values.boxes.sandboxApiVersion) 0 -}}
{{- end }}

{{- define "autonomi.boxer" -}}
{{- printf "%s-boxer" (include "autonomi.fullname" .) -}}
{{- end }}

{{- define "autonomi.stopper" -}}
{{- printf "%s-stopper" (include "autonomi.fullname" .) -}}
{{- end }}

{{/* The settings of docs/runtime.md section 7, as env entries. Same names for the worker and the Control Plane. */}}
{{- define "autonomi.boxes.env" -}}
{{- include "autonomi.boxes.check" . }}
- name: LOKI_BOX_DRIVER
  value: kubernetes
- name: LOKI_BOX_NAMESPACE
  value: {{ include "autonomi.boxes.namespace" . | quote }}
- name: LOKI_BOX_RUNTIME_CLASS
  value: {{ .Values.boxes.runtimeClassName | default "" | quote }}
- name: LOKI_BOX_END_MINUTES
  value: {{ .Values.boxes.endMinutes | quote }}
- name: LOKI_BOX_NODE_SELECTOR
  value: {{ .Values.boxes.nodeSelector | default dict | toJson | quote }}
- name: LOKI_BOX_TOLERATIONS
  value: {{ .Values.boxes.tolerations | default list | toJson | quote }}
- name: LOKI_BOX_SANDBOX_API
  value: {{ .Values.boxes.sandboxApiVersion | quote }}
- name: LOKI_INSTALL_ID
  value: {{ include "autonomi.boxes.installId" . | quote }}
{{- end }}

{{/* The one place a chart rule lets pods ask names from: the cluster's own DNS pods (CoreDNS carries k8s-app: kube-dns too), or the
peers in security.networkPolicy.dns.to on dns.port. No default is written in values.yaml: a new key there renames every worker Job. */}}
{{- define "autonomi.dnsRule" -}}
{{- $dns := .Values.security.networkPolicy.dns | default dict }}
{{- $port := int ($dns.port | default 53) -}}
- to:
{{- if $dns.to }}
    {{- toYaml $dns.to | nindent 4 }}
{{- else }}
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: kube-system
      podSelector:
        matchLabels:
          k8s-app: kube-dns
{{- end }}
  ports:
    - {port: {{ $port }}, protocol: UDP}
    - {port: {{ $port }}, protocol: TCP}
{{- end }}

{{/* A hand-written egress list, with each {clusterDNS: true} entry replaced by the rule above. Called with a dict: root, rules. */}}
{{- define "autonomi.egress" -}}
{{- $root := .root }}
{{- range $i, $rule := .rules }}
{{- if $i }}{{ "\n" }}{{ end }}
{{- if and (kindIs "map" $rule) (hasKey $rule "clusterDNS") }}
{{- if or (ne (len $rule) 1) (ne (toString $rule.clusterDNS) "true") }}
{{- fail "An egress entry with clusterDNS is written clusterDNS: true and nothing else." }}
{{- end }}
{{- include "autonomi.dnsRule" $root }}
{{- else }}
{{- toYaml (list $rule) }}
{{- end }}
{{- end }}
{{- end }}
