CREATE TABLE `app_problems` (`id` text PRIMARY KEY NOT NULL, `org_id` text, `line_id` text NOT NULL, `key` text NOT NULL, `title` text NOT NULL, `first_at` text NOT NULL, `last_at` text NOT NULL, `times` integer NOT NULL DEFAULT 1, `firing_id` text, `live_at` text, `count_before` integer, `count_after` integer, `since_live` integer NOT NULL DEFAULT 0, `checked_at` text, `state` text NOT NULL DEFAULT 'watching', `note` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_problems_line_key` ON `app_problems` (`line_id`,`key`);
--> statement-breakpoint
CREATE TABLE `stand_in_yes` (`org_id` text NOT NULL, `host` text NOT NULL, `said_by` text NOT NULL, `said_at` text NOT NULL, PRIMARY KEY(`org_id`,`host`));
