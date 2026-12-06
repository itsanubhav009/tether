-- Idempotency storage for tools with external effects (invariant I1).
-- The primary key (run_id, idem_key) is the unique index that makes a second dispatch
-- of the same call find the first one instead of creating a new effect.
CREATE TABLE tool_calls (
  run_id        uuid        NOT NULL REFERENCES runs(id),
  idem_key      text        NOT NULL,
  step_index    integer     NOT NULL,
  tool_name     text        NOT NULL,
  args          jsonb       NOT NULL,
  status        text        NOT NULL CHECK (status IN ('started', 'completed')),
  result        jsonb,
  is_error      boolean,
  -- >1 means the effect was attempted again after a crash between effect and commit
  attempts      integer     NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  PRIMARY KEY (run_id, idem_key),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL))
);

-- The sql_query tool runs as this role. It can read one aggregate view and nothing else.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tether_agent_readonly') THEN
    CREATE ROLE tether_agent_readonly NOLOGIN;
  END IF;
END
$$;
GRANT tether_agent_readonly TO CURRENT_USER;

CREATE VIEW agent_run_stats AS
  SELECT status,
         count(*)::int              AS runs,
         sum(step_count)::int       AS steps,
         sum(cost_micro_usd)::bigint AS cost_micro_usd
    FROM runs
   GROUP BY status;

GRANT SELECT ON agent_run_stats TO tether_agent_readonly;
