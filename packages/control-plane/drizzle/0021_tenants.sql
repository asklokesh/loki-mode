ALTER TABLE `actions` ADD `org_id` text;--> statement-breakpoint
CREATE INDEX `actions_org_ts` ON `actions` (`org_id`,`ts`);--> statement-breakpoint
ALTER TABLE `ask_threads` ADD `org_id` text;--> statement-breakpoint
ALTER TABLE `audit` ADD `org_id` text;--> statement-breakpoint
ALTER TABLE `campaigns` ADD `org_id` text;--> statement-breakpoint
ALTER TABLE `changes` ADD `org_id` text;--> statement-breakpoint
CREATE INDEX `changes_org` ON `changes` (`org_id`);--> statement-breakpoint
ALTER TABLE `orgs` ADD `owner` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue_items` ADD `org_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `org_id` text;--> statement-breakpoint
CREATE INDEX `runs_org` ON `runs` (`org_id`);