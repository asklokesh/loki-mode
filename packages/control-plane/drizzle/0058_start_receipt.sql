-- Optional exact outcome for an existing actor-scoped request reservation.
ALTER TABLE queue_operation_keys ADD COLUMN start_receipt text;
