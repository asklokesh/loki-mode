CREATE TABLE `saved_views` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `person` text NOT NULL, `page` text NOT NULL, `name` text NOT NULL, `query` text NOT NULL, `shared` integer NOT NULL DEFAULT 0, `created_at` text NOT NULL, `updated_at` text NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX `saved_views_name` ON `saved_views` (`org_id`,`person`,`page`,`name`);
--> statement-breakpoint
CREATE TABLE `person_prefs` (`org_id` text NOT NULL, `person` text NOT NULL, `density` text NOT NULL DEFAULT 'comfortable', `theme` text NOT NULL DEFAULT 'system', `updated_at` text NOT NULL, PRIMARY KEY(`org_id`,`person`));
--> statement-breakpoint
CREATE TABLE `org_invites` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `role` text NOT NULL, `invited_by` text NOT NULL, `created_at` text NOT NULL, `expires_at` text NOT NULL, `secret_sha256` text NOT NULL, `used_at` text, `used_by` text, `revoked_at` text);
--> statement-breakpoint
CREATE INDEX `org_invites_org` ON `org_invites` (`org_id`);
