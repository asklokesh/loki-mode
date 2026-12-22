ALTER TABLE `runs` ADD `trace_id` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `goal_id` text;
--> statement-breakpoint
ALTER TABLE `runs` ADD `label_version` integer;
--> statement-breakpoint
ALTER TABLE `queue_items` ADD `trace_id` text;
--> statement-breakpoint
UPDATE `runs` SET `trace_id` = (SELECT json_extract(e.`data`, '$.trace_id') FROM `events` e WHERE e.`source_id` = `runs`.`source_id` AND e.`run_id` = `runs`.`run_id` AND e.`type` = 'run.started' ORDER BY e.`seq` LIMIT 1), `goal_id` = (SELECT json_extract(e.`data`, '$.goal_id') FROM `events` e WHERE e.`source_id` = `runs`.`source_id` AND e.`run_id` = `runs`.`run_id` AND e.`type` = 'run.started' ORDER BY e.`seq` LIMIT 1);
--> statement-breakpoint
CREATE INDEX `runs_ended` ON `runs` (`ended_at`);
--> statement-breakpoint
CREATE TABLE `montrics_checks` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `checked_at` text NOT NULL, `differences` integer NOT NULL, `body` text NOT NULL);
--> statement-breakpoint
CREATE TABLE `montrics_settings` (`org_id` text PRIMARY KEY NOT NULL, `people_names` integer DEFAULT 0 NOT NULL, `set_by` text NOT NULL, `set_at` text NOT NULL);
