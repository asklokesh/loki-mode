CREATE TABLE `allowed_endpoints` (
	`org_id` text NOT NULL,
	`host` text NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `host`)
);
