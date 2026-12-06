import { cpus } from "node:os";
import { pino } from "pino";
import { driveRun } from "../src/agent/loop.js";
import { createPool } from "../src/db/pool.js";
import { migrate } from "../src/db/migrate.js";
import { claimRun, commitEvents } from "../src/lease.js";
import { FakeProvider, stepsPlan } from "../src/model/fake.js";
import { createRun } from "../src/store.js";
import { ToolRegistry } from "../src/tools/registry.js";

/**
 * Measures runtime overhead, not model latency: the fake model answers instantly, so what
 * is timed is Postgres round trips, locking and the reducer. Run against an empty database.
 */
const pool = createPool(process.env.DATABASE_URL, 40);
await migrate(pool);
const pg = (await pool.query<{ server_version: string }>("SHOW server_version")).rows[0]!.server_version;
console.log(`machine: ${cpus()[0]?.model} x${cpus().length}, Node ${process.version}, Postgres ${pg}\n`);

// 1. Claim throughput: W workers race to claim and finish R runs.
for (const workers of [1, 8, 32]) {
  const R = 1000;
  for (let i = 0; i < R; i++) await createRun(pool, { goal: "bench", budgetMicroUsd: 1 });
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: workers }, async (_, w) => {
      for (;;) {
        const got = await claimRun(pool, `bench-${w}`, 30_000);
        if (!got) return;
        await commitEvents(pool, got.lease, got.state, [
          { type: "run_finished", payload: { status: "succeeded", output: null, error: null } },
        ]);
      }
    }),
  );
  const s = (performance.now() - t0) / 1000;
  console.log(`claim+finish, ${String(workers).padStart(2)} workers: ${R} runs in ${s.toFixed(2)}s = ${(R / s).toFixed(0)} runs/s`);
}

// 2. Per-step overhead: one 200-step agent with a pure no-op tool, so each step is
//    one model_called commit plus one tool_result commit.
const STEPS = 200;
await createRun(pool, { goal: "bench steps", maxSteps: STEPS + 1, budgetMicroUsd: 1e12 });
const registry = new ToolRegistry([
  { name: "noop", description: "", effect: "pure", inputSchema: { type: "object" }, run: async () => "ok" },
]);
const { lease, state } = (await claimRun(pool, "bench-steps", 600_000))!;
const t0 = performance.now();
const final = await driveRun(
  {
    pool,
    provider: new FakeProvider({ plan: stepsPlan(STEPS, "noop", () => ({})) }),
    registry,
    log: pino({ level: "silent" }),
    signal: new AbortController().signal,
  },
  lease,
  state,
);
const ms = performance.now() - t0;
console.log(`\nagent loop: ${final.stepCount} steps in ${(ms / 1000).toFixed(2)}s = ${(ms / final.stepCount).toFixed(2)} ms runtime overhead per step (model + tool time excluded)`);
await pool.end();
