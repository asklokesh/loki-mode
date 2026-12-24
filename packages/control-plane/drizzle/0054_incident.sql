ALTER TABLE `signals` ADD `kind` text;
--> statement-breakpoint
ALTER TABLE `signals` ADD `key` text;
--> statement-breakpoint
ALTER TABLE `signals` ADD `release` text;
--> statement-breakpoint
ALTER TABLE `signals` ADD `state` text;
--> statement-breakpoint
ALTER TABLE `signals` ADD `measure` text;
--> statement-breakpoint
ALTER TABLE `signals` ADD `last_at` text;
--> statement-breakpoint
ALTER TABLE `proposals` ADD `kind` text;
--> statement-breakpoint
ALTER TABLE `proposals` ADD `cause` text;
--> statement-breakpoint
ALTER TABLE `proposals` ADD `well_at` text;
--> statement-breakpoint
ALTER TABLE `proposals` ADD `well_say` text;
--> statement-breakpoint
ALTER TABLE `signal_sources` ADD `rule` text;
--> statement-breakpoint
ALTER TABLE `signal_sources` ADD `last_at` text;
--> statement-breakpoint
CREATE INDEX `signals_org_key` ON `signals` (`org_id`,`key`);
