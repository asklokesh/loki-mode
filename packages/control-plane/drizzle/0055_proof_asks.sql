-- One row per check of a run in the running app, claimed before the process starts. A table of its own: the looks sweep fails any row whose process is not its reader.
CREATE TABLE `proof_asks` (`id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `source_id` text NOT NULL, `run_id` text NOT NULL, `state` text NOT NULL, `where_at` text NOT NULL, `by` text NOT NULL, `asked_at` text NOT NULL, `pid` integer, `ended_at` text, `note` text);
--> statement-breakpoint
CREATE UNIQUE INDEX `proof_asks_open` ON `proof_asks` (`source_id`,`run_id`) WHERE "proof_asks"."state" in ('waiting', 'running');
