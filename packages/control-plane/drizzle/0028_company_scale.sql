CREATE TABLE `checker_counts` (
	`org_id` text NOT NULL,
	`model` text NOT NULL,
	`label_version` integer NOT NULL,
	`wrong_cases` integer NOT NULL,
	`wrong_verified` integer NOT NULL,
	`source` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `model`, `label_version`)
);
--> statement-breakpoint
CREATE TABLE `companies` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `company_members` (
	`company_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`created_at` text NOT NULL,
	PRIMARY KEY(`company_id`, `user_id`)
);
--> statement-breakpoint
CREATE INDEX `company_members_user` ON `company_members` (`user_id`);--> statement-breakpoint
CREATE TABLE `knowledge_pushes` (
	`tenant` text NOT NULL,
	`source_id` text NOT NULL,
	`commit_sha` text NOT NULL,
	`received_at` text NOT NULL,
	`state` text NOT NULL,
	`started_at` text,
	`indexed_at` text,
	`note` text,
	PRIMARY KEY(`tenant`, `source_id`)
);
--> statement-breakpoint
CREATE INDEX `knowledge_pushes_state` ON `knowledge_pushes` (`state`,`received_at`);--> statement-breakpoint
CREATE TABLE `member_scopes` (
	`org_id` text NOT NULL,
	`user_id` text NOT NULL,
	`scope` text NOT NULL,
	`subject` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `user_id`, `scope`, `subject`)
);
--> statement-breakpoint
CREATE TABLE `model_endpoints` (
	`org_id` text NOT NULL,
	`host` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `host`)
);
--> statement-breakpoint
CREATE TABLE `run_answers` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`org_id` text,
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`question_sha256` text NOT NULL,
	`answer` text NOT NULL,
	`decide` integer DEFAULT 0 NOT NULL,
	`actor` text NOT NULL,
	`created_at` text NOT NULL,
	`state` text NOT NULL,
	`decided_by` text,
	`decided_at` text
);
--> statement-breakpoint
CREATE INDEX `run_answers_run` ON `run_answers` (`source_id`,`run_id`,`question_sha256`);--> statement-breakpoint
CREATE TABLE `run_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text,
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`actor` text NOT NULL,
	`body` text NOT NULL,
	`sha256` text NOT NULL,
	`created_at` text NOT NULL,
	`taken_at` text
);
--> statement-breakpoint
CREATE INDEX `run_notes_run` ON `run_notes` (`source_id`,`run_id`);--> statement-breakpoint
ALTER TABLE `orgs` ADD `company_id` text;