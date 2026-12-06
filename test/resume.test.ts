import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import { createRun, loadEvents } from "../src/store.js";
import { DATABASE_URL, resetDb, testPool } from "./helpers.js";
import { exited, spawnWorker, waitFor } from "./spawn.js";

let pool: Pool;
let dir: string;
beforeAll(async () => {
  pool = await testPool();
  dir = await mkdtemp(path.join(tmpdir(), "tether-resume-"));
});
afterAll(async () => {
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetDb(pool);
});

const committedSteps = async (runId: string) =>
  (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND type = 'model_called'", [runId]))
    .rows[0]!.n;

async function callsByPid(log: string): Promise<Map<number, number>> {
  const counts = new Map<number, number>();
  for (const line of (await readFile(log, "utf8")).split("\n").filter(Boolean)) {
    counts.set(Number(line), (counts.get(Number(line)) ?? 0) + 1);
  }
  return counts;
}

describe("crash resume (P4)", () => {
  it("SIGKILL at step 4 of 7: a new worker finishes the run and calls the model exactly 7-4 more times", async () => {
    const callLog = path.join(dir, "calls-kill.log");
    await writeFile(callLog, "");
    const env = {
      DATABASE_URL,
      PROVIDER: "fake",
      FAKE_STEPS: "7",
      FAKE_TOOL: "write_file",
      FAKE_CALL_LOG: callLog,
      // Each model call takes 1s, so the test can kill between "step 4 committed" and "step 5 committed".
      FAKE_LATENCY_MS: "1000",
      ARTIFACT_DIR: dir,
      LEASE_MS: "1500",
      HEARTBEAT_MS: "300",
      POLL_MS: "100",
    };
    const runId = await createRun(pool, { goal: "seven steps", maxSteps: 10, budgetMicroUsd: 10_000_000 });

    const first = spawnWorker(env);
    await waitFor(async () => (await committedSteps(runId)) >= 4, 30_000);
    first.kill("SIGKILL");
    expect((await exited(first)).signal).toBe("SIGKILL");
    const stepsAtKill = await committedSteps(runId);
    expect(stepsAtKill).toBe(4);

    const second = spawnWorker(env);
    await waitFor(
      async () => (await pool.query("SELECT 1 FROM runs WHERE id = $1 AND status = 'succeeded'", [runId])).rowCount === 1,
      30_000,
    );
    second.kill("SIGTERM");
    expect((await exited(second)).code).toBe(0);

    // I2: the resumed worker paid only for the steps that were not committed.
    const calls = await callsByPid(callLog);
    expect(calls.get(second.pid!)).toBe(7 - stepsAtKill);
    // The killed worker may have had step 5 in flight: that one call is the price of a crash.
    expect(calls.get(first.pid!)).toBeGreaterThanOrEqual(stepsAtKill);
    expect(calls.get(first.pid!)).toBeLessThanOrEqual(stepsAtKill + 1);

    const events = await loadEvents(pool, runId);
    const steps = events.flatMap((e) => (e.type === "model_called" ? [e.payload.step] : []));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const attempts = events.flatMap((e) => (e.type === "lease_acquired" ? [e.payload.attempt] : []));
    expect(attempts).toEqual([1, 2]);
    for (let s = 1; s <= 6; s++) {
      expect(await readFile(path.join(dir, "runs", runId, `step-${s}.txt`), "utf8")).toBe(`step ${s}`);
    }
  });

  it("SIGTERM finishes the step in flight, releases the lease at once, and exits 0", async () => {
    const callLog = path.join(dir, "calls-term.log");
    await writeFile(callLog, "");
    const runId = await createRun(pool, { goal: "graceful", maxSteps: 10, budgetMicroUsd: 10_000_000 });
    const worker = spawnWorker({
      DATABASE_URL,
      PROVIDER: "fake",
      FAKE_STEPS: "7",
      FAKE_CALL_LOG: callLog,
      FAKE_LATENCY_MS: "800",
      ARTIFACT_DIR: dir,
      LEASE_MS: "30000",
      HEARTBEAT_MS: "5000",
    });
    await waitFor(async () => (await callsByPid(callLog)).get(worker.pid!) === 2, 30_000);
    worker.kill("SIGTERM");
    expect((await exited(worker)).code).toBe(0);

    const { rows } = await pool.query("SELECT status, step_count, lease_owner FROM runs WHERE id = $1", [runId]);
    // The call that was in flight when SIGTERM arrived was committed, not thrown away...
    expect(rows[0].step_count).toBe(2);
    // ...and the run is immediately claimable, without waiting 30s for the lease to expire.
    expect(rows[0].lease_owner).toBeNull();
    expect(rows[0].status).not.toBe("succeeded");
  });
});
