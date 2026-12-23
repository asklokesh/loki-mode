CREATE TABLE `saved_envs` (`org_id` text NOT NULL, `repo` text NOT NULL, `commit_sha` text NOT NULL, `ref` text NOT NULL, `store` text NOT NULL, `size_bytes` integer, `state` text NOT NULL, `note` text, `by` text NOT NULL, `at` text NOT NULL, `last_start_ms` integer, `last_used_at` text, `fell_back` integer NOT NULL DEFAULT 0, PRIMARY KEY(`org_id`, `repo`));
--> statement-breakpoint
CREATE TABLE `footprints` (`org_id` text NOT NULL, `item_id` text NOT NULL, `repo` text NOT NULL, `files` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `item_id`));
--> statement-breakpoint
CREATE INDEX `footprints_repo` ON `footprints` (`org_id`,`repo`);
--> statement-breakpoint
CREATE TABLE `backlog_sort` (`org_id` text NOT NULL, `repo` text NOT NULL, `issue` text NOT NULL, `title` text NOT NULL, `grp` text NOT NULL, `reason` text NOT NULL, `question` text, `same_as` text, `expected` text, `sweep_id` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`, `issue`));
--> statement-breakpoint
CREATE TABLE `previews` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `work` text, `repo` text NOT NULL, `address` text NOT NULL, `state` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `previews_work` ON `previews` (`org_id`,`work`);
--> statement-breakpoint
CREATE TABLE `preview_points` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `preview_id` text NOT NULL, `route` text NOT NULL, `element` text NOT NULL, `text` text NOT NULL, `area` text, `by` text NOT NULL, `state` text NOT NULL, `item_id` text, `trace_id` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `preview_points_preview` ON `preview_points` (`org_id`,`preview_id`);
--> statement-breakpoint
CREATE TABLE `estate_rows` (`org_id` text NOT NULL, `repo` text NOT NULL, `key` text NOT NULL, `value` text NOT NULL, `evidence` text NOT NULL, `scan_id` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`, `key`));
--> statement-breakpoint
CREATE TABLE `standing_rules` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `kind` text NOT NULL, `key` text NOT NULL, `version` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `removed_at` text);
--> statement-breakpoint
CREATE TABLE `team_pools` (`org_id` text NOT NULL, `team` text NOT NULL, `usd` integer NOT NULL, `owner` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `team`));
--> statement-breakpoint
CREATE TABLE `number_sources` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `name` text NOT NULL, `address` text NOT NULL, `key_ref` text, `by` text NOT NULL, `at` text NOT NULL, `removed_at` text, `last_test` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `number_sources_name` ON `number_sources` (`org_id`,`name`);
--> statement-breakpoint
CREATE TABLE `watched_numbers` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `source_id` text NOT NULL, `repo` text, `work` text, `proposal_id` text, `query` text NOT NULL, `window_min` integer NOT NULL, `live_at` text, `before_value` text, `after_value` text, `state` text NOT NULL, `note` text, `by` text NOT NULL, `trace_id` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `watched_numbers_repo` ON `watched_numbers` (`org_id`,`repo`);
--> statement-breakpoint
CREATE TABLE `events_out` (`org_id` text PRIMARY KEY NOT NULL, `address` text NOT NULL, `secret_ref` text, `by` text NOT NULL, `at` text NOT NULL, `last_test` text, `cursor_at` text);
--> statement-breakpoint
CREATE TABLE `events_sent` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `type` text NOT NULL, `subject` text NOT NULL, `state` text NOT NULL, `note` text, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `events_sent_at` ON `events_sent` (`org_id`,`at`);
--> statement-breakpoint
CREATE TABLE `edge_moves` (`org_id` text NOT NULL, `repo` text NOT NULL, `id` text NOT NULL, `cases` integer NOT NULL, `same` integer NOT NULL, `differ` integer NOT NULL, `first_diff` text, `old_address` text NOT NULL, `new_address` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`, `id`));