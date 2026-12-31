-- The answer a writing tool call gave, repeated instead of a second send, and the tool a person named to say what happened to a call.
CREATE TABLE `tool_results` (`call_id` text PRIMARY KEY NOT NULL, `org_id` text NOT NULL, `text` text NOT NULL, `at` text NOT NULL);
--> statement-breakpoint
CREATE TABLE `tool_status_reads` (`server_id` text NOT NULL, `tool` text NOT NULL, `status_tool` text NOT NULL, `by` text NOT NULL, `at` text NOT NULL, PRIMARY KEY(`server_id`, `tool`));
