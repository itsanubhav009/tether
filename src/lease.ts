import { hostname } from "node:os";
import type { Pool, PoolClient } from "./db/pool.js";
import { inTx } from "./db/pool.js";
import { apply, type RunEvent, type RunState } from "./events.js";
import { appendEvents, loadState, writeProjection } from "./store.js";

/**
 * A lease is ownership of one run by one worker for one attempt. `attempt` is the
 * fencing token: every claim increments it, and every write a worker makes checks it,
 * so a worker that lost its lease (paused, partitioned, slow) cannot write after
 * another worker has taken over.
 */
export interface Lease {
  runId: string;
  workerId: string;
  attempt: number;
}

export class LeaseLost extends Error {
  constructor(lease: Lease) {
    super(`lease lost: run ${lease.runId} attempt ${lease.attempt} is no longer held by ${lease.workerId}`);
  }
}

/**
 * Claims the oldest run that is not finished and not under a live lease.
 * FOR UPDATE SKIP LOCKED lets 20 workers run this at once without blocking each other
 * and without two of them picking the same row: a row locked by one claimer is skipped
 * by the rest. All time comparisons use the database clock, never the worker's.
 */
export async function claimRun(
  pool: Pool,
  workerId: string,
  leaseMs: number,
): Promise<{ lease: Lease; state: RunState } | null> {
  return inTx(pool, async (c) => {
    const { rows } = await c.query<{ id: string; attempt: number }>(
      `UPDATE runs
          SET lease_owner = $1,
              lease_expires_at = now() + make_interval(secs => $2::float8 / 1000),
              attempt = attempt + 1
        WHERE id = (
          SELECT id FROM runs
           WHERE status IN ('queued', 'running', 'waiting_tool')
             AND (lease_expires_at IS NULL OR lease_expires_at < now())
           ORDER BY created_at, id
           LIMIT 1
           FOR UPDATE SKIP LOCKED
        )
      RETURNING id, attempt`,
      [workerId, leaseMs],
    );
    const row = rows[0];
    if (!row) return null;
    const lease: Lease = { runId: row.id, workerId, attempt: row.attempt };
    await appendEvents(c, lease.runId, [{ type: "lease_acquired", payload: { worker: workerId, attempt: row.attempt } }]);
    const state = await loadState(c, lease.runId);
    await writeProjection(c, lease.runId, state);
    return { lease, state };
  });
}

/** Extends the lease. Returns false if this worker no longer holds it. */
export async function heartbeat(pool: Pool, lease: Lease, leaseMs: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE runs SET lease_expires_at = now() + make_interval(secs => $4::float8 / 1000)
      WHERE id = $1 AND lease_owner = $2 AND attempt = $3`,
    [lease.runId, lease.workerId, lease.attempt, leaseMs],
  );
  return rowCount === 1;
}

/**
 * Runs fn in a transaction that first proves this worker still holds a live lease,
 * and keeps the run row locked until commit so nothing can take the lease mid-write.
 */
export async function withFence<T>(pool: Pool, lease: Lease, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  return inTx(pool, async (c) => {
    const { rowCount } = await c.query(
      `SELECT 1 FROM runs
        WHERE id = $1 AND lease_owner = $2 AND attempt = $3 AND lease_expires_at > now()
        FOR UPDATE`,
      [lease.runId, lease.workerId, lease.attempt],
    );
    if (rowCount !== 1) throw new LeaseLost(lease);
    return fn(c);
  });
}

/**
 * The one way a worker changes a run: append events and update the projection in a
 * single fenced transaction. Either the step and its state transition both commit or
 * neither does (invariant I4).
 */
export async function commitEvents(
  pool: Pool,
  lease: Lease,
  state: RunState,
  events: readonly RunEvent[],
  extra?: (c: PoolClient) => Promise<void>,
): Promise<RunState> {
  return withFence(pool, lease, async (c) => {
    if (extra) await extra(c);
    await appendEvents(c, lease.runId, events);
    const next = events.reduce<RunState>((s, e) => apply(s, e), state);
    await writeProjection(c, lease.runId, next);
    return next;
  });
}

/** Gives the run back without finishing it, so another worker can claim it at once. */
export async function releaseLease(pool: Pool, lease: Lease): Promise<void> {
  await pool.query(
    "UPDATE runs SET lease_owner = NULL, lease_expires_at = NULL WHERE id = $1 AND lease_owner = $2 AND attempt = $3",
    [lease.runId, lease.workerId, lease.attempt],
  );
}

export async function registerWorker(pool: Pool, workerId: string): Promise<void> {
  await pool.query(
    `INSERT INTO workers (id, hostname, pid) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET last_seen_at = now(), stopped_at = NULL`,
    [workerId, hostname(), process.pid],
  );
}

export async function touchWorker(pool: Pool, workerId: string): Promise<void> {
  await pool.query("UPDATE workers SET last_seen_at = now() WHERE id = $1", [workerId]);
}

export async function markWorkerStopped(pool: Pool, workerId: string): Promise<void> {
  await pool.query("UPDATE workers SET stopped_at = now() WHERE id = $1", [workerId]);
}
