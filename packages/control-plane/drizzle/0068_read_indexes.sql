CREATE INDEX IF NOT EXISTS `actions_kind_target` ON `actions` (`kind`,`target`,`org_id`,`id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `audit_action_org_ts` ON `audit` (`action`,`org_id`,`ts`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `project_repos_lower` ON `project_repos` (lower(`repo`),`org_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `queue_items_created` ON `queue_items` (`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `queue_items_org_created` ON `queue_items` (`org_id`,`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_run_id` ON `runs` (`run_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_started_by` ON `runs` (`started_by`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_trace` ON `runs` (`trace_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_org_started` ON `runs` (`org_id`,`started_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_org_repo_started` ON `runs` (`org_id`,lower(`origin_repo`),`started_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_origin_repo` ON `runs` (`origin_repo`,`source_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `runs_pr_lower` ON `runs` (lower(`pr_url`));--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `work_index_answered` ON `work_index` (`answered`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `work_index_waiting` ON `work_index` (`waiting_on`);
