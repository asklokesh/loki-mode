ALTER TABLE `queue_items` ADD `lease_epoch` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `store_events` (`run` text NOT NULL, `seq` integer NOT NULL, `epoch` integer NOT NULL, `body` text NOT NULL, `created_at` text NOT NULL, PRIMARY KEY(`run`, `seq`));
--> statement-breakpoint
CREATE TABLE `store_late` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `run` text NOT NULL, `seq` integer NOT NULL, `epoch` integer NOT NULL, `body` text NOT NULL, `created_at` text NOT NULL);
--> statement-breakpoint
CREATE TABLE `store_leases` (`run` text PRIMARY KEY NOT NULL, `org_id` text, `holder` text, `token_sha256` text, `epoch` integer DEFAULT 0 NOT NULL, `expires_at` text);
--> statement-breakpoint
CREATE TABLE `store_timers` (`run` text NOT NULL, `name` text NOT NULL, `due_at` text NOT NULL, PRIMARY KEY(`run`, `name`));
--> statement-breakpoint
CREATE TABLE `store_inbox` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `run` text NOT NULL, `sender` text NOT NULL, `body` text NOT NULL, `created_at` text NOT NULL);
--> statement-breakpoint
CREATE INDEX `store_inbox_run` ON `store_inbox` (`run`, `id`);
--> statement-breakpoint
CREATE TABLE `stops` (`id` text PRIMARY KEY NOT NULL, `kind` text NOT NULL, `target` text NOT NULL, `org_id` text, `reason` text, `stopped_by` text NOT NULL, `stopped_at` text NOT NULL, `reached` text, `lifted_at` text, `lifted_by` text);
--> statement-breakpoint
CREATE INDEX `stops_open` ON `stops` (`kind`, `target`, `lifted_at`);
