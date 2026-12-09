CREATE TABLE `pr_outcomes` (
	`pr_url` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`state` text,
	`merged_at` text,
	`merge_sha` text,
	`head_sha` text,
	`base_default` integer,
	`revert` text,
	`revert_rule` text,
	`revert_ref` text,
	`revert_at` text,
	`observed_at` text,
	`revert_checked_at` text,
	`revert_misses` integer DEFAULT 0 NOT NULL,
	`withdrawn_at` text,
	`withdrawn_rule` text,
	`withdrawn_ref` text,
	`override` text,
	`override_by` text,
	`override_at` text,
	`override_reason` text,
	`checked_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `pr_outcomes_repo` ON `pr_outcomes` (`repo`);
