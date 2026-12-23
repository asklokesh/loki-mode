CREATE TABLE `switch_setups` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `profile` text NOT NULL, `names` text NOT NULL, `before` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, `undone_at` text);
--> statement-breakpoint
CREATE INDEX `switch_setups_org` ON `switch_setups` (`org_id`);
--> statement-breakpoint
CREATE TABLE `issue_answers` (`org_id` text NOT NULL, `source_id` text NOT NULL, `run_id` text NOT NULL, `issue` text NOT NULL, `comment_id` text NOT NULL, `comment_url` text, `by_login` text NOT NULL, `asked_at` text, `at` text NOT NULL, `used` integer NOT NULL DEFAULT 1, PRIMARY KEY(`org_id`, `source_id`, `run_id`));
--> statement-breakpoint
CREATE TABLE `learn_looks` (`org_id` text NOT NULL, `repo` text NOT NULL, `pr` integer NOT NULL, `state` text NOT NULL, `added` integer NOT NULL DEFAULT 0, `note` text, `at` text NOT NULL, PRIMARY KEY(`org_id`, `repo`, `pr`));
--> statement-breakpoint
INSERT INTO `org_switches` (`org_id`, `name`, `state`, `by`, `at`) SELECT `org_id`, 'saved_env', 'on', `by`, `at` FROM `org_switches` WHERE `name` = 'env_keep' AND `state` = 'on' AND `org_id` NOT IN (SELECT `org_id` FROM `org_switches` WHERE `name` = 'saved_env');
--> statement-breakpoint
UPDATE `org_switches` SET `state` = 'on' WHERE `name` = 'saved_env' AND `org_id` IN (SELECT `org_id` FROM `org_switches` WHERE `name` = 'env_keep' AND `state` = 'on');
--> statement-breakpoint
UPDATE `backlog_take` SET `on_now` = 0 WHERE `org_id` NOT IN (SELECT `org_id` FROM `org_switches` WHERE `name` = 'take' AND `state` = 'on');
--> statement-breakpoint
DELETE FROM `org_switches` WHERE `name` IN ('env_keep', 'take');
