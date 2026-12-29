-- Private source state. No grants to cr_ingest or changes to existing runs.
CREATE TABLE cr.task_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_key text NOT NULL REFERENCES cr.projects,
  name text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('ci','slaim','worker')),
  digest text NOT NULL UNIQUE,
  issued_by bigint NOT NULL REFERENCES cr.github_users,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX task_token_project ON cr.task_tokens(project_key, created_at DESC);

CREATE TABLE cr.task_pools (
  run text PRIMARY KEY,
  project_key text NOT NULL REFERENCES cr.projects,
  -- Preserve declaration order for the existing report writer.
  manifest json NOT NULL,
  report_id bigint UNIQUE REFERENCES cr.runs,
  state text NOT NULL CHECK (state IN ('draft','running','paused','completed','failed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Configuration and point counts change under the same lock as the tasks.
  counts jsonb NOT NULL,
  points jsonb NOT NULL
);
CREATE INDEX task_pool_project ON cr.task_pools(project_key, created_at DESC);

CREATE TABLE cr.task_items (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run text NOT NULL REFERENCES cr.task_pools,
  task text NOT NULL,
  configuration text NOT NULL,
  lab_only boolean NOT NULL,
  max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
  tries integer NOT NULL DEFAULT 0,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','active','succeeded','failed','cancelled')),
  work jsonb NOT NULL,
  points jsonb NOT NULL CHECK (octet_length((points->0->'non_scaling_params')::text) <= 2000),
  point_count integer GENERATED ALWAYS AS (jsonb_array_length(points)) STORED,
  UNIQUE(run,task),
  UNIQUE(run,configuration)
);
CREATE INDEX task_queue ON cr.task_items(run, state, id);
CREATE INDEX task_general ON cr.task_items(run, id) WHERE state = 'queued' AND NOT lab_only;

CREATE TABLE cr.task_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id bigint NOT NULL REFERENCES cr.task_items,
  token_id uuid NOT NULL REFERENCES cr.task_tokens,
  state text NOT NULL DEFAULT 'claimed'
    CHECK (state IN ('claimed','waiting','running','succeeded','failed','cancelled','lost','refused')),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  lease_until timestamptz NOT NULL,
  reported_at timestamptz,
  outcome text,
  machine text,
  started_at bigint,
  finished_at bigint,
  peak_memory_mb double precision,
  exit_code integer,
  error text,
  url text
);
CREATE INDEX task_attempt_history ON cr.task_attempts(item_id, claimed_at);
CREATE UNIQUE INDEX one_live_attempt ON cr.task_attempts(item_id)
  WHERE state IN ('claimed','waiting','running');
CREATE INDEX task_expiry ON cr.task_attempts(lease_until)
  WHERE state IN ('claimed','waiting','running');
