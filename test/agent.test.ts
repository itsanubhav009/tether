import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driveRun } from "../src/agent/loop.js";
import type { Pool } from "../src/db/pool.js";
import { reduce } from "../src/events.js";
import { claimRun } from "../src/lease.js";
import { FakeProvider, stepsPlan, type FakePlan } from "../src/model/fake.js";
import { FsArtifactStore, writeFileTool } from "../src/tools/builtin.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { createRun, loadEvents } from "../src/store.js";
import { resetDb, testPool } from "./helpers.js";

let pool: Pool;
let dir: string;
const log = pino({ level: "silent" });

beforeAll(async () => {
  pool = await testPool();
  dir = await mkdtemp(path.join(tmpdir(), "tether-"));
});
afterAll(async () => {
  await pool.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetDb(pool);
});

async function runToEnd(plan: FakePlan, opts: { maxSteps?: number; budgetMicroUsd?: number } = {}) {
  const provider = new FakeProvider({ plan });
  const registry = new ToolRegistry([writeFileTool(new FsArtifactStore(dir))]);
  const runId = await createRun(pool, { goal: "write files", maxSteps: opts.maxSteps ?? 10, budgetMicroUsd: opts.budgetMicroUsd ?? 1_000_000 });
  const { lease, state } = (await claimRun(pool, "w1", 30_000))!;
  const final = await driveRun({ pool, provider, registry, log, signal: new AbortController().signal }, lease, state);
  return { runId, final, provider };
}

describe("agent loop (P3)", () => {
  it("runs a tool-calling agent to completion and accounts for every token", async () => {
    const { runId, final, provider } = await runToEnd(
      stepsPlan(3, "write_file", (s) => ({ path: `notes/step-${s}.txt`, content: `step ${s}` })),
    );
    expect(final.status).toBe("succeeded");
    expect(final.output).toBe("done after 3 steps");
    expect(provider.calls).toBe(3);
    expect(await readFile(path.join(dir, "runs", runId, "notes/step-2.txt"), "utf8")).toBe("step 2");

    const events = await loadEvents(pool, runId);
    const modelCalls = events.filter((e) => e.type === "model_called");
    const expectedCost = modelCalls.reduce((sum, e) => sum + (e.type === "model_called" ? e.payload.costMicroUsd : 0), 0);
    const { rows } = await pool.query("SELECT status, step_count, cost_micro_usd, tokens_in, lease_owner FROM runs");
    expect(rows[0]).toMatchObject({ status: "succeeded", step_count: 3, cost_micro_usd: expectedCost, lease_owner: null });
    expect(rows[0].tokens_in).toBe(reduce(events).tokensIn);
  });

  it("fails a run that hits its step limit, after exactly max_steps model calls", async () => {
    const forever: FakePlan = () => ({ text: "again", toolCalls: [{ name: "write_file", input: { path: "x", content: "y" } }] });
    const { final, provider } = await runToEnd(forever, { maxSteps: 4 });
    expect(final.status).toBe("failed");
    expect(final.error).toBe("step limit 4 reached");
    expect(provider.calls).toBe(4);
  });

  it("halts in budget_exceeded and does not run the tool calls of the step that overspent", async () => {
    // One fake call costs well over 100 micro-dollars.
    const { runId, final, provider } = await runToEnd(
      stepsPlan(5, "write_file", (s) => ({ path: `b-${s}.txt`, content: "x" })),
      { budgetMicroUsd: 100 },
    );
    expect(final.status).toBe("budget_exceeded");
    expect(provider.calls).toBe(1);
    const events = await loadEvents(pool, runId);
    expect(events.filter((e) => e.type === "tool_result")).toHaveLength(0);
  });

  it("turns invalid tool arguments into an error result the model can see", async () => {
    const plan: FakePlan = (history) =>
      history.some((t) => t.kind === "tool_results")
        ? { text: "gave up", toolCalls: [] }
        : { text: "", toolCalls: [{ name: "write_file", input: { path: 42 } }] };
    const { runId, final } = await runToEnd(plan);
    expect(final.status).toBe("succeeded");
    const result = (await loadEvents(pool, runId)).find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ payload: { isError: true } });
    expect(JSON.stringify(result)).toMatch(/must be string/);
  });
});
