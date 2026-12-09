CREATE TABLE `team_repos` (
	`org_id` text NOT NULL,
	`team_id` text NOT NULL,
	`repo` text NOT NULL,
	PRIMARY KEY(`org_id`, `team_id`, `repo`)
);
--> statement-breakpoint
CREATE INDEX `team_repos_repo` ON `team_repos` (`org_id`,`repo`);
