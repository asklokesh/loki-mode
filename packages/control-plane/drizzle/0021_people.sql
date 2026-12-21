CREATE TABLE `identities` (
	`org_id` text NOT NULL,
	`user_id` text NOT NULL,
	`subject` text,
	`external_id` text,
	`active` integer DEFAULT 1 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `user_id`)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `identities_subject` ON `identities` (`org_id`,`subject`);--> statement-breakpoint
CREATE TABLE `sso_providers` (
	`org_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`issuer` text NOT NULL,
	`client_id` text,
	`secret_ref` text,
	`sso_url` text,
	`idp_cert` text,
	`base_url` text NOT NULL,
	`default_role` text,
	`group_claim` text DEFAULT 'groups' NOT NULL,
	`group_roles` text DEFAULT '{}' NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `sso_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`data` text NOT NULL,
	`expires_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `teams` ADD `provisioned` integer DEFAULT 0 NOT NULL;