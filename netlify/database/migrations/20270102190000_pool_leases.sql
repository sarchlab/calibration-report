-- One lease for everything that a token has of a pool, so that renewing it
-- writes one row, however many attempts there are. It adds to an attempt's
-- own lease: an attempt can only be marked lost once both are over.
CREATE TABLE cr.pool_leases (
  run text NOT NULL REFERENCES cr.task_pools,
  token_id uuid NOT NULL REFERENCES cr.task_tokens,
  lease_until timestamptz NOT NULL,
  PRIMARY KEY (run, token_id)
);
