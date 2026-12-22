CREATE TABLE `scorecards` (
	`org_id` text NOT NULL,
	`repo` text NOT NULL,
	`body` text NOT NULL,
	`sent_at` text NOT NULL,
	`sent_by` text NOT NULL,
	PRIMARY KEY(`org_id`, `repo`)
);
--> statement-breakpoint
ALTER TABLE `run_notes` ADD `refused` text;