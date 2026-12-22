CREATE TABLE `hub_browsers` (`id` text PRIMARY KEY NOT NULL, `secret_sha256` text NOT NULL, `label` text NOT NULL, `how` text NOT NULL, `local` integer DEFAULT 1 NOT NULL, `created_at` text NOT NULL, `last_used_at` text, `revoked_at` text);
--> statement-breakpoint
ALTER TABLE `sso_providers` ADD `domains` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `sso_providers` ADD `required` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `sso_providers` ADD `draft` text;
--> statement-breakpoint
ALTER TABLE `sso_providers` ADD `last_test` text;
--> statement-breakpoint
ALTER TABLE `org_invites` ADD `for_user` text;
