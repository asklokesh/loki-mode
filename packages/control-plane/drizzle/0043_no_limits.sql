CREATE TABLE `chat_doors` (`org_id` text NOT NULL, `adapter` text NOT NULL, `mode` text NOT NULL, `signing_ref` text, `token_ref` text, `app_token_ref` text, `bot_name` text, `bot_id` text, `last_test` text, `real_at` text, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `adapter`));
--> statement-breakpoint
CREATE TABLE `chat_seen` (`org_id` text NOT NULL, `adapter` text NOT NULL, `event_id` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `adapter`, `event_id`));
--> statement-breakpoint
CREATE TABLE `signal_sources` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `kind` text NOT NULL, `name` text NOT NULL, `secret_ref` text, `repo` text, `label` text, `last_test` text, `real_at` text, `by` text NOT NULL, `at` text NOT NULL, `removed_at` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `signal_sources_name` ON `signal_sources` (`org_id`,`name`);
--> statement-breakpoint
CREATE TABLE `a2a_callers` (`org_id` text NOT NULL, `caller` text NOT NULL, `limit_usd` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `removed_at` text, PRIMARY KEY(`org_id`, `caller`));
--> statement-breakpoint
CREATE TABLE `a2a_pushes` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `task_id` text NOT NULL, `url` text NOT NULL, `token_ref` text, `by` text NOT NULL, `at` text NOT NULL, `last_sent` text, `last_result` text);
--> statement-breakpoint
CREATE INDEX `a2a_pushes_task` ON `a2a_pushes` (`task_id`);
--> statement-breakpoint
CREATE TABLE `org_scans` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `owner` text NOT NULL, `repo` text NOT NULL, `state` text NOT NULL, `step` text, `pid` integer, `started_at` text NOT NULL, `ended_at` text, `note` text);
--> statement-breakpoint
CREATE INDEX `org_scans_owner` ON `org_scans` (`org_id`,`owner`);
--> statement-breakpoint
ALTER TABLE `tool_servers` ADD `real_at` text;
--> statement-breakpoint
ALTER TABLE `org_ready` ADD `missing_secret` text;
