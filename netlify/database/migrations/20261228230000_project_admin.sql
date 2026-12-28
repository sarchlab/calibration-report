-- Hosted management has its own identity and permissions. No grants to
-- cr_ingest, which continues to operate through the existing writer functions.
CREATE TABLE cr.github_users (
  github_id bigint PRIMARY KEY CHECK (github_id > 0),
  login text NOT NULL
);

CREATE TABLE cr.project_maintainers (
  project_key text REFERENCES cr.projects (key) ON DELETE CASCADE,
  github_id bigint REFERENCES cr.github_users ON DELETE CASCADE,
  PRIMARY KEY (project_key, github_id)
);

CREATE TABLE cr.sessions (
  digest text PRIMARY KEY,
  github_id bigint NOT NULL REFERENCES cr.github_users ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON cr.sessions (expires_at);

-- The short-lived GitHub device code is server-side only. The browser
-- receives the human-readable user code and an independent opaque cookie.
CREATE TABLE cr.device_logins (
  digest text PRIMARY KEY,
  device_code text NOT NULL,
  user_code text NOT NULL,
  expires_at timestamptz NOT NULL,
  poll_after timestamptz NOT NULL,
  interval_seconds integer NOT NULL
);
CREATE INDEX device_logins_expiry ON cr.device_logins (expires_at);
