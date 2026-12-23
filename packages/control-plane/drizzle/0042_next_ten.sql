CREATE TABLE `org_switches` (`org_id` text NOT NULL, `name` text NOT NULL, `state` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `name`));
--> statement-breakpoint
CREATE TABLE `org_ready` (`org_id` text NOT NULL, `owner` text NOT NULL, `repo` text NOT NULL, `commit_sha` text, `state` text NOT NULL, `first_error` text, `build_cmd` text, `test_cmd` text, `recipe` text, `scan_id` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`));
--> statement-breakpoint
CREATE TABLE `chat_people` (`org_id` text NOT NULL, `adapter` text NOT NULL, `chat_user` text NOT NULL, `person` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `adapter`, `chat_user`));
--> statement-breakpoint
CREATE TABLE `chat_lines` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `adapter` text NOT NULL, `channel` text NOT NULL, `thread` text NOT NULL, `chat_user` text NOT NULL, `person` text, `kind` text NOT NULL, `text` text NOT NULL, `work` text, `item_id` text, `trace_id` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `chat_lines_thread` ON `chat_lines` (`org_id`,`thread`);
--> statement-breakpoint
CREATE INDEX `chat_lines_work` ON `chat_lines` (`work`);
--> statement-breakpoint
CREATE TABLE `playbooks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `name` text NOT NULL, `body` text NOT NULL, `from_run` text, `by` text NOT NULL, `shared` integer NOT NULL DEFAULT 1, `at` text NOT NULL, `removed_at` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `playbooks_name` ON `playbooks` (`org_id`,`name`);
--> statement-breakpoint
CREATE TABLE `scan_findings` (`key` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `repo` text NOT NULL, `tool` text NOT NULL, `rule` text NOT NULL, `file` text NOT NULL, `line` integer, `severity` text NOT NULL, `text` text NOT NULL, `state` text NOT NULL, `first_seen` text NOT NULL, `last_seen` text NOT NULL, `import_id` text NOT NULL, `item_id` text, `by` text);
--> statement-breakpoint
CREATE INDEX `scan_findings_org_repo` ON `scan_findings` (`org_id`,`repo`);
--> statement-breakpoint
CREATE TABLE `tool_servers` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `name` text NOT NULL, `address` text NOT NULL, `key_ref` text, `added_by` text NOT NULL, `at` text NOT NULL, `removed_at` text, `last_test` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `tool_servers_name` ON `tool_servers` (`org_id`,`name`);
--> statement-breakpoint
CREATE TABLE `tool_rules` (`server_id` text NOT NULL, `tool` text NOT NULL, `rule` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`server_id`, `tool`));
--> statement-breakpoint
CREATE TABLE `tool_calls` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `server_id` text NOT NULL, `tool` text NOT NULL, `outcome` text NOT NULL, `ms` integer, `source_id` text, `run_id` text, `session` text, `work` text, `goal` text, `trace_id` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `tool_calls_run` ON `tool_calls` (`run_id`);
--> statement-breakpoint
CREATE TABLE `signals` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `source` text NOT NULL, `customer` text, `text` text NOT NULL, `count` integer NOT NULL, `proposal_id` text NOT NULL, `stand_in` integer NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `signals_proposal` ON `signals` (`proposal_id`);
--> statement-breakpoint
CREATE TABLE `proposals` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `repo` text, `title` text NOT NULL, `why` text NOT NULL, `state` text NOT NULL, `decided_by` text, `decided_at` text, `item_id` text, `at` text NOT NULL, `updated_at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `proposals_org_state` ON `proposals` (`org_id`,`state`);
--> statement-breakpoint
CREATE TABLE `assessments` (`org_id` text NOT NULL, `repo` text NOT NULL, `commit_sha` text NOT NULL, `body` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`));
--> statement-breakpoint
CREATE TABLE `book_sections` (`org_id` text NOT NULL, `repo` text NOT NULL, `id` text NOT NULL, `title` text NOT NULL, `text` text NOT NULL, `sources` text NOT NULL, `commit_sha` text, `made_at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`, `id`));
--> statement-breakpoint
CREATE TABLE `book_edits` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `repo` text NOT NULL, `section` text NOT NULL, `text` text NOT NULL, `state` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `item_id` text);
--> statement-breakpoint
CREATE TABLE `a2a_tasks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `context_id` text, `caller` text NOT NULL, `text` text NOT NULL, `repo` text, `state` text NOT NULL, `quote` text, `item_id` text, `result` text, `trace_id` text NOT NULL, `at` text NOT NULL, `updated_at` text NOT NULL);
