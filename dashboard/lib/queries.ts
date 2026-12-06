import type { RunEvent } from "@core/events";
import { db } from "./db";

export interface RunRow {
  id: string;
  goal: string;
  status: string;
  step_count: number;
  max_steps: number;
  attempt: number;
  tokens_in: number;
  tokens_out: number;
  cost_micro_usd: number;
  budget_micro_usd: number;
  lease_owner: string | null;
  created_at: Date;
  finished_at: Date | null;
  output: string | null;
  error: string | null;
}

export async function listRuns(limit = 100): Promise<RunRow[]> {
  const { rows } = await db().query<RunRow>(
    `SELECT id, goal, status, step_count, max_steps, attempt, tokens_in, tokens_out, cost_micro_usd,
            budget_micro_usd, lease_owner, created_at, finished_at, output, error
       FROM runs ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return rows;
}

export async function getRun(id: string): Promise<RunRow | null> {
  const { rows } = await db().query<RunRow>(
    `SELECT id, goal, status, step_count, max_steps, attempt, tokens_in, tokens_out, cost_micro_usd,
            budget_micro_usd, lease_owner, created_at, finished_at, output, error
       FROM runs WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

export interface StoredEvent {
  seq: number;
  created_at: Date;
  event: RunEvent;
}

export async function getEvents(id: string): Promise<StoredEvent[]> {
  const { rows } = await db().query<{ seq: number; type: RunEvent["type"]; payload: unknown; created_at: Date }>(
    "SELECT seq, type, payload, created_at FROM run_events WHERE run_id = $1 ORDER BY seq",
    [id],
  );
  return rows.map((r) => ({ seq: r.seq, created_at: r.created_at, event: { type: r.type, payload: r.payload } as RunEvent }));
}

export interface Liveness {
  workersAlive: number;
  workers: { id: string; last_seen_at: Date; holding: number }[];
  leasesHeld: number;
  byStatus: Record<string, number>;
  spentMicroUsd: number;
}

/** A worker counts as alive if it heartbeated in the last 15 seconds (three missed beats at 5s). */
export async function liveness(): Promise<Liveness> {
  const [workers, leases, statuses] = await Promise.all([
    db().query<{ id: string; last_seen_at: Date; holding: number }>(
      `SELECT w.id, w.last_seen_at,
              (SELECT count(*)::int FROM runs r WHERE r.lease_owner = w.id AND r.lease_expires_at > now()) AS holding
         FROM workers w
        WHERE w.stopped_at IS NULL AND w.last_seen_at > now() - interval '15 seconds'
        ORDER BY w.started_at`,
    ),
    db().query<{ n: number }>("SELECT count(*)::int AS n FROM runs WHERE lease_owner IS NOT NULL AND lease_expires_at > now()"),
    db().query<{ status: string; n: number; spent: number }>(
      "SELECT status, count(*)::int AS n, coalesce(sum(cost_micro_usd), 0)::bigint AS spent FROM runs GROUP BY status",
    ),
  ]);
  return {
    workersAlive: workers.rows.length,
    workers: workers.rows,
    leasesHeld: leases.rows[0]!.n,
    byStatus: Object.fromEntries(statuses.rows.map((r) => [r.status, r.n])),
    spentMicroUsd: statuses.rows.reduce((a, r) => a + r.spent, 0),
  };
}

export const usd = (micro: number) => `$${(micro / 1_000_000).toFixed(micro < 10_000 ? 6 : 4)}`;
