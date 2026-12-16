-- Preserve the grants on both overloads. Only a legacy row without
-- device identity may move out of the unassigned project (0002).
CREATE OR REPLACE FUNCTION cr.open_run(run_key text, report json, benchmarks json, progress json, project text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  run_id bigint;
  stored_project text;
  stored_logical_run text;
BEGIN
  IF project IS NULL OR NOT EXISTS (SELECT FROM cr.projects WHERE key = project) THEN
    PERFORM cr.fail('unknown project');
  END IF;

  run_id := cr.open_run(run_key, report, benchmarks, progress);
  SELECT project_key, logical_run INTO stored_project, stored_logical_run
  FROM cr.runs WHERE id = run_id;
  IF stored_project = 'unassigned' AND project <> stored_project AND stored_logical_run IS NULL THEN
    UPDATE cr.runs SET project_key = project, revision = revision + 1, updated_at = now()
    WHERE id = run_id;
  ELSIF stored_project <> project THEN
    PERFORM cr.fail('run belongs to another project');
  END IF;
  RETURN run_id;
END $$;

-- Validate the fields used in the INSERT before binding a new key (0007).
CREATE OR REPLACE FUNCTION cr.open_run(run_key text, report json, benchmarks json, progress json,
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
  IF logical_run !~ '^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$' THEN
    PERFORM cr.fail('logical_run must follow the run key grammar');
  END IF;
  IF btrim(device) = '' OR octet_length(device) > 200 OR device ~ '[[:cntrl:]]' THEN
    PERFORM cr.fail('device must be nonblank and at most 200 bytes without control characters');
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
