import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driveRun } from "../src/agent/loop.js";
import type { Pool } from "../src/db/pool.js";
import { canonicalJson } from "../src/events.js";
import { claimRun } from "../src/lease.js";
import { FakeProvider, stepsPlan } from "../src/model/fake.js";
import { replayRun } from "../src/replay.js";
import { createRun } from "../src/store.js";
import { FsArtifactStore, writeFileTool } from "../src/tools/builtin.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { resetDb, testPool } from "./helpers.js";

let pool: Pool;
let dir: string;
beforeAll(async () => {
  pool = await testPool();
  dir = await mkdtemp(path.join(tmpdir(), "tether-replay-"));
});
afterAll(async () => {
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("deterministic replay (I6)", () => {
  it("replaying a finished run reproduces the identical final state, byte for byte, and matches the projection", async () => {
    const runId = await createRun(pool, { goal: "replay me", maxSteps: 10, budgetMicroUsd: 10_000_000 });
    const provider = new FakeProvider({ plan: stepsPlan(5, "write_file", (s) => ({ path: `r${s}`, content: `${s}` })) });
    const { lease, state } = (await claimRun(pool, "w", 30_000))!;
    const live = await driveRun(
      {
        pool,
        provider,
        registry: new ToolRegistry([writeFileTool(new FsArtifactStore(dir))]),
        log: pino({ level: "silent" }),
        signal: new AbortController().signal,
      },
      lease,
      state,
    );
    const callsBefore = provider.calls;

    const a = await replayRun(pool, runId);
    const b = await replayRun(pool, runId);
    expect(a.digest).toBe(b.digest);
    expect(canonicalJson(a.final)).toBe(canonicalJson(live));
    expect(provider.calls).toBe(callsBefore); // replay is read-only

    const { rows } = await pool.query(
      "SELECT status, step_count, tokens_in, tokens_out, cost_micro_usd, output, attempt FROM runs WHERE id = $1",
      [runId],
    );
    expect(rows[0]).toEqual({
      status: a.final.status,
      step_count: a.final.stepCount,
      tokens_in: a.final.tokensIn,
      tokens_out: a.final.tokensOut,
      cost_micro_usd: a.final.costMicroUsd,
      output: a.final.output,
      attempt: a.final.attempts,
    });
    expect(a.states).toHaveLength(a.events.length);
  });
});
