import type { Pool, PoolClient } from "./db/pool.js";
import { reduce, TERMINAL, type RunEvent, type RunState } from "./events.js";

type Queryable = Pool | PoolClient;

export interface NewRun {
  goal: string;
  maxSteps?: number;
  budgetMicroUsd: number;
  /** Idempotency key from an at-least-once upstream: the same value always yields the same run. */
  externalId?: string;
}

export async function createRun(q: Queryable, run: NewRun): Promise<string> {
  const { rows } = await q.query<{ id: string }>("SELECT tether_enqueue($1, $2, $3, $4) AS id", [
    run.goal,
    run.maxSteps ?? 20,
    run.budgetMicroUsd,
    run.externalId ?? null,
  ]);
  return rows[0]!.id;
}

/** Returns false if the run was already finished. */
export async function cancelRun(q: Queryable, runId: string, reason = "cancelled by user"): Promise<boolean> {
  const { rows } = await q.query<{ ok: boolean }>("SELECT tether_cancel($1, $2) AS ok", [runId, reason]);
  return rows[0]!.ok;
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
