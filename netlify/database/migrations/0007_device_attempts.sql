-- A physical key still owns its declarations, observations, revision, and
-- lifecycle. Producers opt in to grouping by giving every retry a new key.
ALTER TABLE cr.runs
  ADD COLUMN logical_run text CHECK (logical_run ~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$'),
  ADD COLUMN device_key text CHECK (btrim(device_key) <> '' AND octet_length(device_key) <= 200
                                    AND device_key !~ '[[:cntrl:]]'),
  ADD CONSTRAINT device_identity CHECK ((logical_run IS NULL) = (device_key IS NULL));

CREATE INDEX runs_device_attempts ON cr.runs (project_key, logical_run, device_key, id DESC)
  WHERE logical_run IS NOT NULL;

CREATE FUNCTION cr.open_run(run_key text, report json, benchmarks json, progress json,
                            project text, logical_run text, device text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  attempt cr.runs;
BEGIN
  IF project IS NULL OR NOT EXISTS (SELECT FROM cr.projects WHERE key = project) THEN
    PERFORM cr.fail('unknown project');
  END IF;
  IF logical_run IS NULL OR device IS NULL THEN
    PERFORM cr.fail('logical_run and device are required together');
  END IF;
  PERFORM cr.check_report(report);
  PERFORM cr.check_progress(progress);
  -- Bind only on insertion. A replay or a concurrent opener must present
  -- the same identity, and a legacy run cannot be claimed by a new writer.
  INSERT INTO cr.runs (key, title, description, progress, project_key, logical_run, device_key)
  VALUES (run_key, report ->> 'title', report ->> 'description', progress::jsonb,
          project, logical_run, device)
  ON CONFLICT (key) DO NOTHING;
  attempt := cr.lock_run(run_key);
  IF (attempt.project_key, attempt.logical_run, attempt.device_key)
     IS DISTINCT FROM (project, logical_run, device) THEN
    PERFORM cr.fail('attempt belongs to a different project, logical run or device');
  END IF;
  -- All declaration validation, resume rules and revisions remain shared.
  RETURN cr.open_run(run_key, report, benchmarks, progress, project);
END $$;

REVOKE EXECUTE ON FUNCTION cr.open_run(text, json, json, json, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cr.open_run(text, json, json, json, text, text, text) TO cr_ingest;
