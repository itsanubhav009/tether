import type { Pool, PoolClient } from "./db/pool.js";
import { inTx } from "./db/pool.js";
import { reduce, TERMINAL, type RunEvent, type RunState } from "./events.js";

type Queryable = Pool | PoolClient;

export interface NewRun {
  goal: string;
  maxSteps?: number;
  budgetMicroUsd: number;
}

export async function createRun(pool: Pool, run: NewRun): Promise<string> {
  const maxSteps = run.maxSteps ?? 20;
  return inTx(pool, async (c) => {
    const { rows } = await c.query<{ id: string }>(
      "INSERT INTO runs (goal, max_steps, budget_micro_usd) VALUES ($1, $2, $3) RETURNING id",
      [run.goal, maxSteps, run.budgetMicroUsd],
    );
    const id = rows[0]!.id;
    await appendEvents(c, id, [
      { type: "run_created", payload: { goal: run.goal, maxSteps, budgetMicroUsd: run.budgetMicroUsd } },
    ]);
    return id;
  });
}

/** Appends events in order and returns the seq the database assigned to each. */
export async function appendEvents(c: PoolClient, runId: string, events: readonly RunEvent[]): Promise<number[]> {
  const seqs: number[] = [];
  for (const e of events) {
    // seq is a required column but the BEFORE INSERT trigger overwrites whatever we pass.
    const { rows } = await c.query<{ seq: number }>(
      "INSERT INTO run_events (run_id, seq, type, payload) VALUES ($1, 0, $2, $3) RETURNING seq",
      [runId, e.type, JSON.stringify(e.payload)],
    );
    seqs.push(rows[0]!.seq);
  }
  return seqs;
}

export async function loadEvents(q: Queryable, runId: string): Promise<RunEvent[]> {
  const { rows } = await q.query<{ type: RunEvent["type"]; payload: unknown }>(
    "SELECT type, payload FROM run_events WHERE run_id = $1 ORDER BY seq",
    [runId],
  );
  return rows.map((r) => ({ type: r.type, payload: r.payload }) as RunEvent);
}

export async function loadState(q: Queryable, runId: string): Promise<RunState> {
  return reduce(await loadEvents(q, runId));
}

/**
 * Writes the projection columns of `runs` from a reduced state. Always called in the
 * same transaction as the append that produced the state, so the projection can never
 * disagree with the log. A terminal state also clears the lease.
 */
export async function writeProjection(c: PoolClient, runId: string, s: RunState): Promise<void> {
  const terminal = TERMINAL.has(s.status);
  await c.query(
    `UPDATE runs SET
       status = $2, step_count = $3, attempt = GREATEST(attempt, $4),
       tokens_in = $5, tokens_out = $6, cost_micro_usd = $7, output = $8, error = $9,
       finished_at = CASE WHEN $10 THEN coalesce(finished_at, now()) ELSE NULL END,
       lease_owner = CASE WHEN $10 THEN NULL ELSE lease_owner END,
       lease_expires_at = CASE WHEN $10 THEN NULL ELSE lease_expires_at END
     WHERE id = $1`,
    [runId, s.status, s.stepCount, s.attempts, s.tokensIn, s.tokensOut, s.costMicroUsd, s.output, s.error, terminal],
  );
}
