-- Tether core schema.
-- run_events is the write-ahead log and the source of truth.
-- runs is a projection of it, kept in the same transaction as every append.

CREATE TABLE runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  goal              text        NOT NULL,
  status            text        NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued','running','waiting_tool','succeeded','failed','budget_exceeded','cancelled')),
  step_count        integer     NOT NULL DEFAULT 0,
  max_steps         integer     NOT NULL DEFAULT 20 CHECK (max_steps > 0),
  -- next value the seq trigger will hand out; the row lock on this column is what makes seq gapless
  next_seq          bigint      NOT NULL DEFAULT 0,
  lease_owner       text,
  lease_expires_at  timestamptz,
  -- incremented on every claim; doubles as the fencing token for every write a worker makes
  attempt           integer     NOT NULL DEFAULT 0,
  tokens_in         bigint      NOT NULL DEFAULT 0,
  tokens_out        bigint      NOT NULL DEFAULT 0,
  cost_micro_usd    bigint      NOT NULL DEFAULT 0,
  budget_micro_usd  bigint      NOT NULL CHECK (budget_micro_usd >= 0),
  output            text,
  error             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  CONSTRAINT lease_fields_together CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CONSTRAINT terminal_runs_hold_no_lease CHECK (
    status NOT IN ('succeeded','failed','budget_exceeded','cancelled')
    OR (lease_owner IS NULL AND finished_at IS NOT NULL)
  )
);

-- Claim scans only non-terminal runs, oldest first.
CREATE INDEX runs_claimable_idx ON runs (created_at)
  WHERE status IN ('queued','running','waiting_tool');

CREATE TABLE run_events (
  run_id      uuid        NOT NULL REFERENCES runs(id),
  seq         bigint      NOT NULL CHECK (seq >= 0),
  type        text        NOT NULL
              CHECK (type IN ('run_created','lease_acquired','model_called','tool_result','run_finished')),
  payload     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, seq)
);

-- seq is assigned by the database, never by the caller. The UPDATE takes a row lock
-- on the parent run, so concurrent appends to one run serialize; a rolled-back append
-- rolls back the counter too, which is why the sequence has no gaps.
CREATE FUNCTION run_events_assign_seq() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  assigned bigint;
BEGIN
  UPDATE runs SET next_seq = next_seq + 1
   WHERE id = NEW.run_id
  RETURNING next_seq - 1 INTO assigned;
  IF assigned IS NULL THEN
    RAISE EXCEPTION 'run % does not exist', NEW.run_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  NEW.seq := assigned;
  RETURN NEW;
END;
$$;

CREATE TRIGGER run_events_seq
  BEFORE INSERT ON run_events
  FOR EACH ROW EXECUTE FUNCTION run_events_assign_seq();

-- The log is append-only. TRUNCATE (used by tests) does not fire row triggers.
CREATE FUNCTION run_events_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'run_events is append-only (% rejected)', TG_OP USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER run_events_append_only
  BEFORE UPDATE OR DELETE ON run_events
  FOR EACH ROW EXECUTE FUNCTION run_events_reject_mutation();
