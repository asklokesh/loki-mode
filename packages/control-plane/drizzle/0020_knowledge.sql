CREATE TABLE `knowledge_sources` (
	`tenant` text NOT NULL DEFAULT '',
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`location` text NOT NULL,
	`config` text NOT NULL DEFAULT '{}',
	`added_at` text NOT NULL,
	`synced_at` text,
	`commit_sha` text,
	`note` text,
	PRIMARY KEY(`tenant`, `id`)
);
--> statement-breakpoint
CREATE TABLE `knowledge_snapshots` (
	`tenant` text NOT NULL DEFAULT '',
	`source_id` text NOT NULL,
	`taken_at` text NOT NULL,
	`ttl_s` integer NOT NULL,
	`access` text NOT NULL,
	`report` text NOT NULL DEFAULT '[]',
	PRIMARY KEY(`tenant`, `source_id`)
);
--> statement-breakpoint
CREATE TABLE `knowledge_identities` (
	`tenant` text NOT NULL DEFAULT '',
	`person` text NOT NULL,
	`principal` text NOT NULL,
	`source_id` text NOT NULL,
	PRIMARY KEY(`tenant`, `person`, `principal`, `source_id`)
);
--> statement-breakpoint
CREATE TABLE `knowledge_items` (
	`n` integer PRIMARY KEY AUTOINCREMENT,
	`tenant` text NOT NULL DEFAULT '',
	`id` text NOT NULL,
	`source_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`url` text,
	`at` text NOT NULL,
	`commit_sha` text,
	`path` text,
	`symbol` text,
	`anchor_sha` text,
	`check_cmd` text,
	`checked_at` text,
	`state` text NOT NULL,
	`state_note` text,
	`access_key` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `knowledge_items_id` ON `knowledge_items` (`tenant`, `id`);
--> statement-breakpoint
CREATE INDEX `knowledge_items_source` ON `knowledge_items` (`tenant`, `source_id`, `path`);
--> statement-breakpoint
CREATE VIRTUAL TABLE `knowledge_fts` USING fts5(title, body, content='knowledge_items', content_rowid='n', tokenize='porter unicode61');
--> statement-breakpoint
CREATE TRIGGER `knowledge_items_ai` AFTER INSERT ON `knowledge_items` BEGIN
	INSERT INTO knowledge_fts(rowid, title, body) VALUES (new.n, new.title, new.body);
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_items_ad` AFTER DELETE ON `knowledge_items` BEGIN
	INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body) VALUES ('delete', old.n, old.title, old.body);
END;
--> statement-breakpoint
CREATE TRIGGER `knowledge_items_au` AFTER UPDATE OF title, body ON `knowledge_items` BEGIN
	INSERT INTO knowledge_fts(knowledge_fts, rowid, title, body) VALUES ('delete', old.n, old.title, old.body);
	INSERT INTO knowledge_fts(rowid, title, body) VALUES (new.n, new.title, new.body);
END;
