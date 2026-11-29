-- A producer may declare in progress.points the expected number of points of
-- benchmarks with a simulator_output series (the points live point progress
-- counts), so points not yet written count as queued.
CREATE OR REPLACE FUNCTION cr.check_progress(progress json) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  k text;
  v json;
BEGIN
  PERFORM cr.check_object(progress,
    ARRAY['started_at', 'updated_at', 'total', 'completed', 'running', 'queued', 'unsuccessful', 'points'],
    ARRAY['total', 'completed', 'running'], 'progress');
  FOR k, v IN SELECT * FROM json_each(progress) LOOP
    IF k IN ('started_at', 'updated_at') THEN
      IF json_typeof(v) NOT IN ('string', 'null') THEN
        PERFORM cr.fail('progress.' || k || ' must be a string or null');
      END IF;
    ELSIF json_typeof(v) <> 'number' THEN
      PERFORM cr.fail('progress.' || k || ' must be a non-negative integer');
    -- Numerically, so 2.0 and 2e0 are integers.
    ELSIF (v #>> '{}')::numeric < 0 OR (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) THEN
      PERFORM cr.fail('progress.' || k || ' must be a non-negative integer');
    END IF;
  END LOOP;
END $$;
