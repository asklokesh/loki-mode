ALTER TABLE `runs` ADD `trace_id` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `goal_id` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `label_version` integer;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `trace_id` text;
--> statement-breakpoint
CREATE INDEX `runs_ended` ON `runs` (`ended_at`);
--> statement-breakpoint
CREATE TABLE `montrics_checks` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `checked_at` text NOT NULL, `differences` integer NOT NULL, `body` text NOT NULL);
--> statement-breakpoint
CREATE TABLE `montrics_settings` (`org_id` text PRIMARY KEY NOT NULL, `people_names` integer DEFAULT 0 NOT NULL, `set_by` text NOT NULL, `set_at` text NOT NULL);
