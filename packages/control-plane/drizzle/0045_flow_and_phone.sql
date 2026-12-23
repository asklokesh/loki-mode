CREATE TABLE `talk_threads` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `person` text NOT NULL, `title` text NOT NULL, `work` text, `at` text NOT NULL, `last_at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `talk_threads_person` ON `talk_threads` (`org_id`,`person`);
--> statement-breakpoint
CREATE TABLE `talk_lines` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `thread_id` text NOT NULL, `by` text NOT NULL, `text` text NOT NULL, `waits` text, `item_id` text, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `talk_lines_thread` ON `talk_lines` (`org_id`,`thread_id`);
--> statement-breakpoint
CREATE TABLE `push_subs` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `person` text NOT NULL, `endpoint` text NOT NULL, `label` text NOT NULL, `at` text NOT NULL, `last_ok_at` text, `last_error` text);
--> statement-breakpoint
CREATE INDEX `push_subs_person` ON `push_subs` (`org_id`,`person`);
--> statement-breakpoint
CREATE TABLE `push_sent` (`org_id` text NOT NULL, `person` text NOT NULL, `need_id` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `person`, `need_id`));
--> statement-breakpoint
CREATE TABLE `backlog_take` (`org_id` text NOT NULL, `repo` text NOT NULL, `per_day` integer NOT NULL, `groups` text NOT NULL, `on_now` integer NOT NULL DEFAULT 1, `by` text NOT NULL, `at` text NOT NULL, `last_day` text, `taken_today` integer NOT NULL DEFAULT 0, `last_say` text, PRIMARY KEY(`org_id`, `repo`));
--> statement-breakpoint
CREATE TABLE `estate_starts` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `rule_id` text NOT NULL, `wide_id` text, `repos` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `state` text NOT NULL, `note` text);
--> statement-breakpoint
CREATE INDEX `estate_starts_rule` ON `estate_starts` (`org_id`,`rule_id`);
--> statement-breakpoint
CREATE TABLE `change_updates` (`org_id` text NOT NULL, `change_id` text NOT NULL, `base` text NOT NULL, `at` text NOT NULL, `result` text NOT NULL, `note` text, `head` text, `was` text, PRIMARY KEY(`org_id`, `change_id`, `base`));
--> statement-breakpoint
CREATE TABLE `stations` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `name` text NOT NULL, `address` text NOT NULL, `secret_ref` text, `state` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `last_test` text, `last_test_ok` integer);
--> statement-breakpoint
CREATE INDEX `stations_org` ON `stations` (`org_id`);
--> statement-breakpoint
CREATE TABLE `station_asks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `station_id` text NOT NULL, `change_id` text NOT NULL, `head` text NOT NULL, `state` text NOT NULL, `note` text, `asked_at` text NOT NULL, `answered_at` text, `lifted_by` text, `trace_id` text);
--> statement-breakpoint
CREATE INDEX `station_asks_change` ON `station_asks` (`org_id`,`change_id`);
--> statement-breakpoint
CREATE TABLE `backups` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `file` text NOT NULL, `size_bytes` integer, `with_keys` integer NOT NULL DEFAULT 0, `sha256` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
ALTER TABLE `saved_envs` ADD `last_run` text;
--> statement-breakpoint
ALTER TABLE `saved_envs` ADD `kept_by` text;
--> statement-breakpoint
ALTER TABLE `events_sent` ADD `tries` integer NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE `events_sent` ADD `next_try_at` text;
--> statement-breakpoint
ALTER TABLE `events_sent` ADD `stopped` integer NOT NULL DEFAULT 0;