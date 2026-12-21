CREATE TABLE `spend_caps` (
	`org_id` text NOT NULL,
	`scope` text NOT NULL,
	`subject` text NOT NULL,
	`usd_micros` integer NOT NULL,
	`warn_pct` integer DEFAULT 80 NOT NULL,
	`set_by` text NOT NULL,
	`set_at` text NOT NULL,
	PRIMARY KEY(`org_id`, `scope`, `subject`)
);
