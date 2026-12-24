-- New file: no table holds what a person read or wrote on the lines of a change.
CREATE TABLE `review_reads` (`org_id` text NOT NULL, `work_id` text NOT NULL, `person` text NOT NULL, `path` text NOT NULL, `blob` text NOT NULL, `head` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`org_id`, `work_id`, `person`, `path`));
--> statement-breakpoint
CREATE TABLE `review_remarks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `work_id` text NOT NULL, `person` text NOT NULL, `path` text NOT NULL, `side` text NOT NULL, `line_from` integer NOT NULL, `line_to` integer NOT NULL, `head` text NOT NULL, `quote` text NOT NULL, `words` text NOT NULL, `host_id` text, `at` text NOT NULL, `sent_at` text, `run_source` text, `run_id` text, `start_say` text);
--> statement-breakpoint
CREATE INDEX `review_remarks_work` ON `review_remarks` (`org_id`, `work_id`);
--> statement-breakpoint
CREATE TABLE `review_verdicts` (`org_id` text NOT NULL, `work_id` text NOT NULL, `person` text NOT NULL, `verdict` text NOT NULL, `head` text NOT NULL, `at` text NOT NULL, `url` text, PRIMARY KEY(`org_id`, `work_id`, `person`, `head`));
