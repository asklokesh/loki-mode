CREATE TABLE `work_index` (`id` text PRIMARY KEY NOT NULL, `org_id` text, `origin_repo` text, `state` text NOT NULL, `closed_because` text, `bucket` text NOT NULL, `waiting_on` text, `proof_label` text NOT NULL, `proof_proven` integer NOT NULL DEFAULT 0, `proof_total` integer NOT NULL DEFAULT 0, `title` text NOT NULL, `asked_by` text, `issue_ref` text, `change_id` text, `goal_id` text, `latest_source` text NOT NULL, `latest_run` text NOT NULL, `started_at` text, `updated_at` text NOT NULL, `state_since` text NOT NULL, `cost_usd` real, `attempts` integer NOT NULL DEFAULT 1, `risk` text, `risk_rank` integer NOT NULL DEFAULT 3, `harm` text, `due_at` text, `cause` text, `hidden` integer NOT NULL DEFAULT 0, `answered` integer NOT NULL DEFAULT 0, `search` text NOT NULL DEFAULT '');
--> statement-breakpoint
CREATE INDEX `work_index_state_updated` ON `work_index` (`state`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `work_index_updated` ON `work_index` (`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `work_index_started` ON `work_index` (`started_at`,`id`);
--> statement-breakpoint
CREATE INDEX `work_index_org` ON `work_index` (`org_id`);
--> statement-breakpoint
CREATE INDEX `work_index_repo` ON `work_index` (`origin_repo`);
--> statement-breakpoint
CREATE TABLE `work_runs` (`source_id` text NOT NULL, `run_id` text NOT NULL, `work_id` text NOT NULL, PRIMARY KEY(`source_id`,`run_id`));
--> statement-breakpoint
CREATE INDEX `work_runs_work` ON `work_runs` (`work_id`);
--> statement-breakpoint
CREATE INDEX `work_runs_run` ON `work_runs` (`run_id`);
--> statement-breakpoint
CREATE TABLE `work_meta` (`k` text PRIMARY KEY NOT NULL, `v` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `events_received` ON `events` (`received_at`);
--> statement-breakpoint
CREATE INDEX `runs_issue` ON `runs` (`issue_ref`);
