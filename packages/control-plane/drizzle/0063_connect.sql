ALTER TABLE `tool_servers` ADD `catalog` text;
--> statement-breakpoint
ALTER TABLE `tool_servers` ADD `fields` text;
--> statement-breakpoint
ALTER TABLE `tool_servers` ADD `writes` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `tool_servers` ADD `state` text;
--> statement-breakpoint
ALTER TABLE `tool_servers` ADD `uses` text;
--> statement-breakpoint
ALTER TABLE `tool_rules` ADD `seen` text;
--> statement-breakpoint
CREATE TABLE `tool_tokens` (
	`org_id` text NOT NULL,
	`server_id` text NOT NULL,
	`sealed` text NOT NULL,
	`expires_at` text,
	`version` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `server_id`)
);
--> statement-breakpoint
CREATE TABLE `tool_sign_ins` (
	`state_hash` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`server_id` text NOT NULL,
	`by` text NOT NULL,
	`sealed` text NOT NULL,
	`at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tool_items` (
	`org_id` text NOT NULL,
	`source_id` text NOT NULL,
	`run_id` text NOT NULL,
	`server_id` text NOT NULL,
	`link` text NOT NULL,
	`at` text NOT NULL,
	`noted_at` text,
	PRIMARY KEY(`org_id`, `source_id`, `run_id`, `server_id`, `link`)
);
