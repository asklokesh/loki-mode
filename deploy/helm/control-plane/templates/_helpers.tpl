{{- define "lcp.fullname" -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- define "lcp.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end -}}
{{- define "lcp.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
{{/*
The Hub runs no model: provider keys belong on the machines that run builds (CLI, queue worker, CI).
Refuse any of them in secretKeys or extraEnv, by name, whether given as a value or a secretKeyRef.
*/}}
{{- define "lcp.noModelKeys" -}}
{{- $model := list "ANTHROPIC_API_KEY" "ANTHROPIC_AUTH_TOKEN" "CLAUDE_CODE_OAUTH_TOKEN" "OPENAI_API_KEY" "OPENROUTER_API_KEY" "GOOGLE_API_KEY" "GEMINI_API_KEY" "AWS_BEARER_TOKEN_BEDROCK" -}}
{{- range .Values.secretKeys -}}
{{- if has (toString .) $model -}}
{{- fail (printf "secretKeys names %s, a model provider key: the Hub pod runs no model and holds no model keys. Set it on the machines that run builds (CLI, queue worker, CI) instead." (toString .)) -}}
{{- end -}}
{{- end -}}
{{- range .Values.extraEnv -}}
{{- if has (toString .name) $model -}}
{{- fail (printf "extraEnv names %s, a model provider key: the Hub pod runs no model and holds no model keys. Set it on the machines that run builds (CLI, queue worker, CI) instead." (toString .name)) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- define "lcp.boxesNamespace" -}}
{{- default (printf "%s-boxes" .Release.Namespace) .Values.stopper.namespace -}}
{{- end -}}
{{- define "lcp.installId" -}}
{{- default (printf "%s/%s" .Release.Namespace .Release.Name | sha256sum | trunc 12) .Values.stopper.installId -}}
{{- end -}}
