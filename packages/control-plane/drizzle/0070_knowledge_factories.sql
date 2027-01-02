CREATE TABLE `knowledge_factories` (
    `tenant` text NOT NULL,
    `list_id` text NOT NULL,
    `generation` integer NOT NULL,
    `revision` text NOT NULL,
    `previous_revision` text,
    `review_token` text NOT NULL,
    `selection` text NOT NULL,
    `name` text NOT NULL,
    `repo_count` integer NOT NULL,
    `yaml` text NOT NULL,
    `saved_at` text NOT NULL,
    `saved_by` text NOT NULL,
    PRIMARY KEY(`tenant`, `list_id`, `generation`)
);
