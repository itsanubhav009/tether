-- The write API for everything that is not a worker (CLI, dashboard, SQS ingester).
-- Keeping it in the database means every writer appends to the log the same way.

-- Set by an upstream system that delivers at-least-once (SQS): the same external id
-- always maps to the same run, so a redelivered message cannot create a second run.
ALTER TABLE runs ADD COLUMN external_id text UNIQUE;

CREATE FUNCTION tether_enqueue(p_goal text, p_max_steps integer, p_budget_micro_usd bigint, p_external_id text DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO runs (goal, max_steps, budget_micro_usd, external_id)
  VALUES (p_goal, p_max_steps, p_budget_micro_usd, p_external_id)
  ON CONFLICT (external_id) DO NOTHING
  RETURNING id INTO v_id;

  IF v_id IS NULL THEN
    -- A concurrent or earlier insert with this external id won; return its run.
    SELECT id INTO v_id FROM runs WHERE external_id = p_external_id;
    RETURN v_id;
  END IF;

  INSERT INTO run_events (run_id, seq, type, payload)
  VALUES (v_id, 0, 'run_created',
          jsonb_build_object('goal', p_goal, 'maxSteps', p_max_steps, 'budgetMicroUsd', p_budget_micro_usd));
  RETURN v_id;
END;
$$;

-- Cancelling appends run_finished and clears the lease in one transaction. A worker
-- still driving the run fails its next fence check and stops: cancellation is fencing.
CREATE FUNCTION tether_cancel(p_run_id uuid, p_reason text DEFAULT 'cancelled by user')
RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM runs
   WHERE id = p_run_id AND status IN ('queued', 'running', 'waiting_tool')
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO run_events (run_id, seq, type, payload)
  VALUES (p_run_id, 0, 'run_finished', jsonb_build_object('status', 'cancelled', 'output', NULL, 'error', p_reason));

  UPDATE runs
     SET status = 'cancelled', output = NULL, error = p_reason, finished_at = now(),
         lease_owner = NULL, lease_expires_at = NULL
   WHERE id = p_run_id;
  RETURN true;
END;
$$;
