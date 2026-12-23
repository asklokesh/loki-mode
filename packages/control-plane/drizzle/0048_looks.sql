CREATE TABLE `looks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `kind` text NOT NULL, `ref` text NOT NULL, `repo` text NOT NULL, `commit_sha` text NOT NULL, `state` text NOT NULL, `answer` text, `why` text, `usd` real, `by` text NOT NULL, `at` text NOT NULL, `ended_at` text);
--> statement-breakpoint
CREATE INDEX `looks_row` ON `looks` (`org_id`,`kind`,`ref`);
