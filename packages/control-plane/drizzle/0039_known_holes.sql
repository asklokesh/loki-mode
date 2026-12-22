CREATE TABLE `hole_findings` (`key` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `repo` text NOT NULL, `file` text NOT NULL, `ecosystem` text NOT NULL, `name` text NOT NULL, `versions` text NOT NULL, `hole_group` text NOT NULL, `ids` text NOT NULL, `severity` text NOT NULL, `first_severity` text NOT NULL, `score` text, `fixed` text NOT NULL, `reach` text NOT NULL, `reach_at` text NOT NULL, `direct` integer, `dev` integer, `via` text NOT NULL, `exploited` text, `first_seen` text NOT NULL, `last_seen` text NOT NULL, `judged` integer NOT NULL DEFAULT 1, `gone_at` text, `gone_commit` text, `back` integer NOT NULL DEFAULT 0, `due_at` text, `rule_sha` text, `group_key` text, `item_id` text, `change_id` text, `last_scan_id` text);
--> statement-breakpoint
CREATE INDEX `hole_findings_org_repo` ON `hole_findings` (`org_id`,`repo`);
--> statement-breakpoint
CREATE INDEX `hole_findings_change` ON `hole_findings` (`change_id`);
--> statement-breakpoint
CREATE TABLE `hole_scans` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `repo` text NOT NULL, `commit_sha` text NOT NULL, `scanner` text NOT NULL, `scanner_version` text NOT NULL, `source_at` text NOT NULL, `reads` text NOT NULL, `versions` text NOT NULL DEFAULT '{}', `asked` integer NOT NULL DEFAULT 0, `withheld` integer NOT NULL DEFAULT 0, `answer_sha256` text NOT NULL, `failure_kind` text, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `hole_scans_org_repo` ON `hole_scans` (`org_id`,`repo`,`at`);
--> statement-breakpoint
CREATE TABLE `hole_decisions` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `finding_key` text NOT NULL, `kind` text NOT NULL, `reason` text, `until` text, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `hole_decisions_finding` ON `hole_decisions` (`org_id`,`finding_key`,`at`);
--> statement-breakpoint
CREATE TABLE `hole_rules` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `rule` text NOT NULL, `sha256` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `hole_rules_org` ON `hole_rules` (`org_id`,`at`);
