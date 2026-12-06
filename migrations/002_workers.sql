-- Liveness of worker processes, for the dashboard. Correctness never depends on this
-- table: ownership of a run is decided only by runs.lease_owner, lease_expires_at and attempt.
CREATE TABLE workers (
  id            text        PRIMARY KEY,
  hostname      text        NOT NULL,
  pid           integer     NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  stopped_at    timestamptz
);
