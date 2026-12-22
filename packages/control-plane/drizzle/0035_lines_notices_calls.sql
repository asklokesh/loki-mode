CREATE TABLE `lines` (`id` text PRIMARY KEY NOT NULL, `org_id` text, `repo` text NOT NULL, `name` text NOT NULL, `file` text NOT NULL, `spec` text NOT NULL, `spec_sha256` text NOT NULL, `off` integer NOT NULL DEFAULT 0, `off_by` text, `off_at` text, `approved_sha256` text, `approved_by` text, `approved_at` text, `moved_from` text, `first_read_at` text NOT NULL, `read_at` text NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX `lines_repo_name` ON `lines` (`repo`,`name`);
--> statement-breakpoint
CREATE TABLE `line_firings` (`id` text PRIMARY KEY NOT NULL, `line_id` text NOT NULL, `org_id` text, `due_at` text NOT NULL, `fired_at` text, `cause` text NOT NULL, `by` text, `late` integer NOT NULL DEFAULT 0, `state` text NOT NULL, `note` text, `item_id` text, `trace_id` text, `source_id` text, `run_id` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `line_firings_once` ON `line_firings` (`line_id`,`due_at`);
--> statement-breakpoint
CREATE TABLE `notice_choices` (`org_id` text NOT NULL DEFAULT '', `person` text NOT NULL, `channels` text NOT NULL, `updated_at` text NOT NULL, PRIMARY KEY(`org_id`,`person`));
--> statement-breakpoint
CREATE TABLE `notice_record` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `org_id` text NOT NULL DEFAULT '', `question_key` text NOT NULL, `person` text NOT NULL, `channel` text NOT NULL, `outcome` text NOT NULL, `note` text, `stand_in` integer NOT NULL DEFAULT 0, `at` text NOT NULL, `source_id` text, `run_id` text, `trace_id` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `notice_record_once` ON `notice_record` (`org_id`,`question_key`,`person`,`channel`);
--> statement-breakpoint
CREATE TABLE `risk_calls` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `org_id` text, `source_id` text NOT NULL, `run_id` text NOT NULL, `kind` text NOT NULL, `tier` text NOT NULL, `said` text NOT NULL, `note` text, `actor` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX `risk_calls_once` ON `risk_calls` (`source_id`,`run_id`,`actor`);
