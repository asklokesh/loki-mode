CREATE TABLE `audit_sinks` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text DEFAULT '' NOT NULL,
	`url` text NOT NULL,
	`secret_ref` text,
	`auth_header` text,
	`marks` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`next_at` text NOT NULL,
	`last_ok_at` text,
	`last_error` text,
	`created_at` text NOT NULL
);
