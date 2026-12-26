-- The finished lines of a run as the Hub worded them, kept so a list, a page and a restart do not compute them again. key and stamp say what they were made from.
CREATE TABLE `run_lines` (`source_id` text NOT NULL, `run_id` text NOT NULL, `key` text NOT NULL, `stamp` text NOT NULL, `lines` text NOT NULL, PRIMARY KEY(`source_id`,`run_id`));
