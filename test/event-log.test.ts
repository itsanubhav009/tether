import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import { inTx } from "../src/db/pool.js";
import { appendEvents, createRun, loadEvents } from "../src/store.js";
import { resetDb, testPool } from "./helpers.js";

let pool: Pool;
beforeAll(async () => {
  pool = await testPool(25);
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("event log (P1)", () => {
  it("500 concurrent appends to one run produce a gapless seq with no duplicates", async () => {
    const runId = await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const N = 500;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        inTx(pool, (c) => appendEvents(c, runId, [{ type: "lease_acquired", payload: { worker: `w${i}`, attempt: i } }])),
      ),
    );
    const { rows } = await pool.query<{ seq: number }>("SELECT seq FROM run_events WHERE run_id = $1 ORDER BY seq", [
      runId,
    ]);
    // seq 0 is run_created, then exactly 1..N
    expect(rows.map((r) => r.seq)).toEqual(Array.from({ length: N + 1 }, (_, i) => i));
    const next = await pool.query<{ next_seq: number }>("SELECT next_seq FROM runs WHERE id = $1", [runId]);
    expect(next.rows[0]!.next_seq).toBe(N + 1);
  });

  it("a rolled-back append leaves no gap", async () => {
    const runId = await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    await expect(
      inTx(pool, async (c) => {
        await appendEvents(c, runId, [{ type: "lease_acquired", payload: { worker: "a", attempt: 1 } }]);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await inTx(pool, (c) => appendEvents(c, runId, [{ type: "lease_acquired", payload: { worker: "b", attempt: 1 } }]));
    const { rows } = await pool.query<{ seq: number }>("SELECT seq FROM run_events WHERE run_id = $1 ORDER BY seq", [
      runId,
    ]);
    expect(rows.map((r) => r.seq)).toEqual([0, 1]);
  });

  it("the database assigns seq even when a caller supplies one", async () => {
    const runId = await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    const { rows } = await pool.query<{ seq: number }>(
      "INSERT INTO run_events (run_id, seq, type, payload) VALUES ($1, 999, 'lease_acquired', '{}') RETURNING seq",
      [runId],
    );
    expect(rows[0]!.seq).toBe(1);
  });

  it("rejects UPDATE and DELETE on the log", async () => {
    const runId = await createRun(pool, { goal: "g", budgetMicroUsd: 1 });
    await expect(pool.query("UPDATE run_events SET payload = '{}' WHERE run_id = $1", [runId])).rejects.toThrow(
      /append-only/,
    );
    await expect(pool.query("DELETE FROM run_events WHERE run_id = $1", [runId])).rejects.toThrow(/append-only/);
  });

  it("rejects an append to a run that does not exist", async () => {
    await expect(
      inTx(pool, (c) =>
        appendEvents(c, "00000000-0000-0000-0000-000000000000", [
          { type: "lease_acquired", payload: { worker: "a", attempt: 1 } },
        ]),
      ),
    ).rejects.toThrow(/does not exist/);
  });

  it("round-trips events in seq order", async () => {
    const runId = await createRun(pool, { goal: "hello", maxSteps: 3, budgetMicroUsd: 10 });
    const events = await loadEvents(pool, runId);
    expect(events).toEqual([{ type: "run_created", payload: { goal: "hello", maxSteps: 3, budgetMicroUsd: 10 } }]);
  });
});
