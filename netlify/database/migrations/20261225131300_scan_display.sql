-- This single existing attempt predates the optional producer setting.
-- Lock the run first, in writer order. Invalidate the manifest without
-- refreshing the last measurement time or changing progress.
WITH target AS (
  SELECT id FROM cr.runs
  WHERE id = 4773 AND project_key = 'mgpusim'
    AND key = 'mgpusim-mi300x-v5.8.1'
    AND logical_run = 'v5.8.1' AND device_key = 'MI300X'
  FOR UPDATE
), changed AS (
  UPDATE cr.benchmarks b SET divide_by_x = true
  FROM target t
  WHERE b.run_id = t.id AND b.key = 'sequential_memory_scan'
    AND b.scaling_param = 'array_bytes' AND b.divide_by_x IS NULL
  RETURNING b.run_id
)
UPDATE cr.runs SET revision = revision + 1 WHERE id IN (SELECT run_id FROM changed);
