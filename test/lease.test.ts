import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import { claimRun, commitEvents, heartbeat, LeaseLost, releaseLease } from "../src/lease.js";
import { createRun } from "../src/store.js";
import { resetDb, testPool } from "./helpers.js";

let pool: Pool;
beforeAll(async () => {
  pool = await testPool(30);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("lease-based claiming (P2)", () => {
  it("20 concurrent workers claim 200 runs with each run claimed exactly once", async () => {
    const RUNS = 200;
    const WORKERS = 20;
    for (let i = 0; i < RUNS; i++) await createRun(pool, { goal: `run ${i}`, budgetMicroUsd: 1 });

    const claimsPerWorker = await Promise.all(
      Array.from({ length: WORKERS }, async (_, w) => {
        let claimed = 0;
        for (;;) {
          const got = await claimRun(pool, `worker-${w}`, 30_000);
          if (!got) return claimed;
          claimed++;
          await commitEvents(pool, got.lease, got.state, [
            { type: "run_finished", payload: { status: "succeeded", output: null, error: null } },
          ]);
        }
      }),
    );

    expect(claimsPerWorker.reduce((a, b) => a + b, 0)).toBe(RUNS);
    // More than one worker did real work, or the test proves nothing about concurrency.
    expect(claimsPerWorker.filter((n) => n > 0).length).toBeGreaterThan(1);

    const perRun = await pool.query<{ claims: number }>(
      "SELECT count(*)::int AS claims FROM run_events WHERE type = 'lease_acquired' GROUP BY run_id",
    );
    expect(perRun.rows).toHaveLength(RUNS);
    expect(perRun.rows.every((r) => r.claims === 1)).toBe(true);

    const status = await pool.query<{ status: string; n: number; leased: number }>(
      "SELECT status, count(*)::int AS n, count(lease_owner)::int AS leased FROM runs GROUP BY status",
    );
    expect(status.rows).toEqual([{ status: "succeeded", n: RUNS, leased: 0 }]);
  });

  it("does not hand out a run whose lease is still live", async () => {
    await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    expect(await claimRun(pool, "a", 30_000)).not.toBeNull();
    expect(await claimRun(pool, "b", 30_000)).toBeNull();
  });

  it("reclaims an expired lease and fences out the previous owner", async () => {
    await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const first = (await claimRun(pool, "a", 200))!;
    expect(first.lease.attempt).toBe(1);
    await sleep(300);

    const second = (await claimRun(pool, "b", 30_000))!;
    expect(second.lease).toMatchObject({ runId: first.lease.runId, workerId: "b", attempt: 2 });

    // The old owner wakes up: its heartbeat fails and its writes are rejected.
    expect(await heartbeat(pool, first.lease, 30_000)).toBe(false);
    await expect(
      commitEvents(pool, first.lease, first.state, [
        { type: "run_finished", payload: { status: "succeeded", output: "zombie", error: null } },
      ]),
    ).rejects.toThrow(LeaseLost);

    const { rows } = await pool.query("SELECT status, lease_owner, attempt FROM runs");
    expect(rows[0]).toEqual({ status: "running", lease_owner: "b", attempt: 2 });
  });

  it("a heartbeat keeps a lease alive past its original expiry", async () => {
    await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const got = (await claimRun(pool, "a", 300))!;
    for (let i = 0; i < 4; i++) {
      await sleep(150);
      expect(await heartbeat(pool, got.lease, 300)).toBe(true);
    }
    expect(await claimRun(pool, "b", 300)).toBeNull();
  });

  it("a released lease is claimable immediately", async () => {
    await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const got = (await claimRun(pool, "a", 30_000))!;
    await releaseLease(pool, got.lease);
    const again = await claimRun(pool, "b", 30_000);
    expect(again?.lease.attempt).toBe(2);
  });
});
