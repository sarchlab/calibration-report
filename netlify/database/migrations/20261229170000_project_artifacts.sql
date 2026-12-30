-- Retiring old tokens strands active leases. Old URL inputs also cannot be
-- served under the digest protocol. Require a coordinated rollout.
-- Lock credentials first, matching task API authorization before pool access.
-- Run the entire migration in a single transaction.
LOCK TABLE cr.task_tokens IN ACCESS EXCLUSIVE MODE;
LOCK TABLE cr.task_pools, cr.task_attempts IN SHARE MODE;
DO $$
BEGIN
  IF EXISTS (SELECT FROM cr.task_attempts WHERE state IN ('claimed','waiting','running')) OR EXISTS (
    SELECT FROM cr.task_pools
    WHERE state IN ('draft','running','paused') AND manifest->'job'->'files' IS NOT NULL
      AND EXISTS (SELECT FROM json_each(manifest->'job'->'files'))
  ) THEN
    RAISE EXCEPTION 'Drain outstanding attempts and finish or cancel pools with legacy files before upgrading.';
  END IF;
END $$;

-- A scoped secret must never silently gain submission or cancellation rights.
-- Keep the old issuer and scope for the audit trail and attempt foreign keys.
ALTER TABLE cr.task_tokens RENAME COLUMN scope TO former_scope;
ALTER TABLE cr.task_tokens ALTER COLUMN former_scope DROP NOT NULL;
UPDATE cr.task_tokens SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
ALTER TABLE cr.task_tokens ADD CHECK (former_scope IS NULL OR revoked_at IS NOT NULL);

ALTER TABLE cr.projects ADD COLUMN artifact_quota_bytes bigint NOT NULL DEFAULT 53687091200
  CHECK (artifact_quota_bytes BETWEEN 0 AND 9007199254740991);

-- An object key identifies one generation. A late deletion can never remove
-- a re-upload of the same content. Only verified objects can be referenced.
CREATE TABLE cr.artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_key text NOT NULL REFERENCES cr.projects,
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  name text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes BETWEEN 0 AND 5368709120),
  state text NOT NULL DEFAULT 'uploading' CHECK (state IN ('uploading','ready','deleting')),
  -- A reservation lasts longer than the signed PUT, including time for a
  -- transfer that began towards the end of the grant.
  upload_until timestamptz NOT NULL,
  expires_at timestamptz,
  CHECK (state = 'ready' OR expires_at IS NOT NULL)
);
CREATE UNIQUE INDEX artifact_by_digest ON cr.artifacts(project_key,sha256) WHERE state <> 'deleting';
CREATE INDEX artifact_expiry ON cr.artifacts(expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE cr.artifact_refs (
  run text NOT NULL REFERENCES cr.task_pools,
  artifact_id uuid NOT NULL REFERENCES cr.artifacts,
  PRIMARY KEY (run,artifact_id)
);
CREATE INDEX artifact_usage ON cr.artifact_refs(artifact_id);
