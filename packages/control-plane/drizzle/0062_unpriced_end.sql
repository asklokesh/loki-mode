-- A finished run whose run.completed recorded cost_usd null was stored with its stage sessions' sum. A row with no change_id is projected again from its
-- events at the next start (changes.ts syncChanges), which now stores the cost as unknown and folds its Change again.
UPDATE `runs` SET `change_id` = NULL WHERE `tampered` = 0 AND `cost_usd` IS NOT NULL AND EXISTS (SELECT 1 FROM `events` e WHERE e.`source_id` = `runs`.`source_id` AND e.`run_id` = `runs`.`run_id` AND e.`type` = 'run.completed' AND e.`ts` = `runs`.`ended_at` AND e.`data` LIKE '%"cost_usd":null%');
