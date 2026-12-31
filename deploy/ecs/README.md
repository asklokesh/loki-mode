# ECS example: Loki Control Plane

`control-plane-task.json` is an example Fargate task definition. Replace the
placeholders (ACCOUNT_ID, REGION and the Secrets
Manager ARNs) before use. No secret values live in the file; ECS injects them
from Secrets Manager at start.

1. Build and push the image from `deploy/hub/Dockerfile` to ECR. The task holds no
   model keys: the Hub runs no model; builds run on CLI machines, queue workers and CI.
2. Create the secrets: the token, and `loki/control-db` holding a postgres:// address. The task reads both from Secrets Manager; the address is
   never in the task file. A database starts empty: runs in an older SQLite file are not moved by this, so copy them first with
   `loki control copy --to postgres://USER@HOST/DB --db PATH`.
3. Register the task: `aws ecs register-task-definition --cli-input-json file://deploy/ecs/control-plane-task.json`
4. Create a service with the desired count you want; every task writes to the one database. Put it behind a private load
   balancer. The task maps `LOKI_CONTROL_TOKEN` from Secrets Manager (`loki/control-token`);
   the server exits 2 on its 0.0.0.0 bind without it, so create that secret first.

One task on a SQLite file instead: remove the `LOKI_CONTROL_DB` secret entry, add the environment entry `LOKI_CONTROL_DB=/data/control.db`, mount an
EFS volume at `/data`, and keep the desired count at 1, as a SQLite file has one writer.

Docs: `docs/control-plane-container.md`.

## Watch task

`loki-watch-task.json` runs `loki issues watch` on Fargate. Replace ACCOUNT_ID, REGION and OWNER/REPO, and create the secrets
`loki/gh-token` and `loki/anthropic-api-key`. Its execution role (`loki-watch-execution`) needs:

- the AWS managed policy `AmazonECSTaskExecutionRolePolicy`
- `secretsmanager:GetSecretValue` on both secrets
- `logs:CreateLogGroup`, because the task sets `awslogs-create-group`

Without the last two the task fails at start.
