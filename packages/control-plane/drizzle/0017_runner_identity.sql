ALTER TABLE `runners` ADD `where_kind` text;--> statement-breakpoint
ALTER TABLE `runners` ADD `pool` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `runner_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `runner_name` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `runner_where` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `runner_pool` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `loki_version` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `actor` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `started_by` text;--> statement-breakpoint
CREATE INDEX `runs_runner` ON `runs` (`runner_id`);