CREATE TABLE cr.projects (
  key text PRIMARY KEY CHECK (key ~ '^[a-z0-9][a-z0-9_-]{0,79}$'),
  name text NOT NULL CHECK (name <> '' AND octet_length(name) <= 200)
);

INSERT INTO cr.projects (key, name) VALUES
  ('mgpusim', 'MGPUSim'), ('poros', 'Poros'), ('unassigned', 'Unassigned');

ALTER TABLE cr.runs ADD COLUMN project_key text NOT NULL
  DEFAULT 'unassigned' REFERENCES cr.projects (key);

UPDATE cr.runs
SET project_key = CASE
  WHEN key ~* '^mgpusim([._-]|$)' OR title ~* '^mgpusim([[:space:]:_-]|$)' THEN 'mgpusim'
  WHEN key ~* '^poros([._-]|$)' OR title ~* '^poros([[:space:]:_-]|$)' THEN 'poros'
  ELSE 'unassigned'
END;

CREATE INDEX runs_project_created_idx ON cr.runs (project_key, created_at DESC, id DESC);

-- Keep the original ingest signature for existing producers. A producer
-- selecting a project can assign an unassigned run or resume in its project.
CREATE FUNCTION cr.open_run(run_key text, report json, benchmarks json, progress json, project text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  run_id bigint;
  stored_project text;
BEGIN
  IF project IS NULL OR NOT EXISTS (SELECT FROM cr.projects WHERE key = project) THEN
    PERFORM cr.fail('unknown project');
  END IF;

  run_id := cr.open_run(run_key, report, benchmarks, progress);
  SELECT project_key INTO stored_project FROM cr.runs WHERE id = run_id;
  IF stored_project = 'unassigned' AND project <> stored_project THEN
    UPDATE cr.runs SET project_key = project, revision = revision + 1, updated_at = now()
    WHERE id = run_id;
  ELSIF stored_project <> project THEN
    PERFORM cr.fail('run belongs to another project');
  END IF;
  RETURN run_id;
END $$;

REVOKE EXECUTE ON FUNCTION cr.open_run(text, json, json, json, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cr.open_run(text, json, json, json, text) TO cr_ingest;
