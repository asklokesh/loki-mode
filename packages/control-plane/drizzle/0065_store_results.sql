-- Packages of each scan and a person's limit on the cost of one accepted change; and who owns a learned fact and until when it holds. Older rows keep null.
CREATE TABLE IF NOT EXISTS `hole_packages` (`org_id` text NOT NULL, `repo` text NOT NULL, `ecosystem` text NOT NULL, `name` text NOT NULL, `version` text NOT NULL, `file` text NOT NULL, `first_seen` text NOT NULL, `scan_id` text NOT NULL, PRIMARY KEY (`org_id`, `repo`, `file`, `ecosystem`, `name`, `version`));
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `cost_limits` (`org_id` text PRIMARY KEY NOT NULL, `usd` real NOT NULL, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
ALTER TABLE `knowledge_items` ADD `owner` text;
--> statement-breakpoint
ALTER TABLE `knowledge_items` ADD `review_by` text;
--> statement-breakpoint
ALTER TABLE `knowledge_items` ADD `expires_on` text;
--> statement-breakpoint
-- a fact marked expired before there was a column for its last day keeps that day, so it is not confirmed as current again
UPDATE `knowledge_items` SET `expires_on` = substr(`state_note`, 12, 10) WHERE `state` = 'stale' AND `state_note` LIKE 'expired on ____-__-__';
