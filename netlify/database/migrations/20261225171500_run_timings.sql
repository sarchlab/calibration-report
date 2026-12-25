-- Small, opt-in timing snapshots. Never add these to launch counts,
-- dispatch aggregates, scheduler progress or existing /summary caches.
CREATE TABLE cr.run_timings (
  run_id bigint PRIMARY KEY REFERENCES cr.runs ON DELETE CASCADE,
  document jsonb NOT NULL CHECK (
    jsonb_typeof(document) = 'object'
    AND document ?& ARRAY['version','device','protocol','reference','unit','start','stop','preparation','counts','cases']
    AND document -> 'version' = '1'::jsonb
    AND jsonb_typeof(document -> 'cases') = 'array'
    AND jsonb_array_length(document -> 'cases') > 0
    AND jsonb_typeof(document -> 'counts') = 'array'
    AND jsonb_array_length(document -> 'counts') > 0
    AND octet_length(document::text) <= 2097152
  )
);

CREATE FUNCTION cr.put_timing(run_key text, snapshot json) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  run cr.runs;
BEGIN
  run := cr.lock_run(run_key);
  PERFORM cr.require_state(run, 'running');
  INSERT INTO cr.run_timings AS t (run_id, document) VALUES (run.id, snapshot::jsonb)
  ON CONFLICT (run_id) DO UPDATE SET document = excluded.document
    WHERE t.document IS DISTINCT FROM excluded.document;
END $$;

REVOKE EXECUTE ON FUNCTION cr.put_timing(text, json) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cr.put_timing(text, json) TO cr_ingest;
