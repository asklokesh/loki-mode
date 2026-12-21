CREATE TABLE `retention` (
	`org_id` text NOT NULL,
	`kind` text NOT NULL,
	`days` integer NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `kind`)
);
