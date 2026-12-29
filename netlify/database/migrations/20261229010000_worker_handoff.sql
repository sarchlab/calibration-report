-- lab_only is the immutable declaration validated on every CI submission.
-- A general worker can relinquish a configuration to the lab once.
ALTER TABLE cr.task_items ADD COLUMN handed_off boolean NOT NULL DEFAULT false;
CREATE INDEX task_lab_queue ON cr.task_items(run)
  WHERE state='queued' AND (lab_only OR handed_off);
