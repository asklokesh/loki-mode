ALTER TABLE `backlog_take` ADD `answer_comments` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `comment_acts` (
	`org_id` text NOT NULL,
	`pr_url` text NOT NULL,
	`words_sha` text NOT NULL,
	`at` text NOT NULL,
	PRIMARY KEY(`org_id`, `pr_url`, `words_sha`)
);
