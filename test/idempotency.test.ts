import { setTimeout as sleep } from "node:timers/promises";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driveRun } from "../src/agent/loop.js";
import type { Pool } from "../src/db/pool.js";
import { claimRun, commitEvents, LeaseLost } from "../src/lease.js";
import { FakeProvider, type FakePlan } from "../src/model/fake.js";
import { createRun, loadEvents } from "../src/store.js";
import { sendWebhookTool } from "../src/tools/builtin.js";
import { executeExternal, idempotencyKey } from "../src/tools/dispatch.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { resetDb, testPool } from "./helpers.js";
import { WebhookSink } from "./sink.js";

const SECRET = "test-secret";
let pool: Pool;
let sink: WebhookSink;
const log = pino({ level: "silent" });
const never = new AbortController().signal;

beforeAll(async () => {
  pool = await testPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
  sink = new WebhookSink(SECRET);
  await sink.start();
});
afterEach(async () => {
  await sink.stop();
});

const webhook = () => sendWebhookTool({ secret: SECRET, allowPrivateNetwork: true });
const registry = () => new ToolRegistry([webhook()]);

/** Step 1 sends `calls` webhooks; step 2 answers. */
const webhookPlan =
  (calls: { url: string; payload: object }[]): FakePlan =>
  (history) =>
    history.some((t) => t.kind === "tool_results")
      ? { text: "sent", toolCalls: [] }
      : { text: "", toolCalls: calls.map((input) => ({ name: "send_webhook", input })) };

async function startRun(plan: FakePlan, leaseMs = 30_000) {
  const runId = await createRun(pool, { goal: "notify", budgetMicroUsd: 10_000_000 });
  const claimed = (await claimRun(pool, "w1", leaseMs))!;
  const provider = new FakeProvider({ plan });
  return { runId, provider, ...claimed };
}

describe("exactly-once tool effects (P5, I1)", () => {
  it("dispatching the same call twice executes it once and returns the stored result the second time", async () => {
    const { lease, state, provider, runId } = await startRun(webhookPlan([]));
    // Commit a model step that asks for one webhook, as a real step would.
    const result = await provider.complete({ system: "", history: state.history, tools: [], maxTokens: 1 });
    const call = { id: "call_1_0", name: "send_webhook", input: { url: sink.url, payload: { n: 1 } } };
    const s1 = await commitEvents(pool, lease, state, [
      { type: "model_called", payload: { step: 1, ...result, toolCalls: [call], stop: "tool_use" } },
    ]);

    const first = await executeExternal(pool, lease, s1.stepCount, call, webhook(), never);
    await pool.query(
      "UPDATE tool_calls SET status = 'completed', result = $2, is_error = false, completed_at = now() WHERE idem_key = $1",
      [first.idemKey, JSON.stringify(first.output)],
    );
    const second = await executeExternal(pool, lease, s1.stepCount, call, webhook(), never);

    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.output).toEqual(first.output);
    expect(sink.deliveries).toHaveLength(1);
    expect(first.idemKey).toBe(idempotencyKey(runId, 1, "send_webhook", call.input));
  });

  it("two identical calls in one step share a key: one delivery, two results", async () => {
    const same = { url: sink.url, payload: { order: 42 } };
    const { lease, state, provider, runId } = await startRun(webhookPlan([same, same]));
    const final = await driveRun({ pool, provider, registry: registry(), log, signal: never }, lease, state);
    expect(final.status).toBe("succeeded");
    expect(sink.deliveries).toHaveLength(1);
    const results = (await loadEvents(pool, runId)).filter((e) => e.type === "tool_result");
    expect(results).toHaveLength(2);
  });

  it("different arguments in one step are different effects", async () => {
    const { lease, state, provider } = await startRun(
      webhookPlan([
        { url: sink.url, payload: { n: 1 } },
        { url: sink.url, payload: { n: 2 } },
      ]),
    );
    await driveRun({ pool, provider, registry: registry(), log, signal: never }, lease, state);
    expect(sink.applied.size).toBe(2);
  });

  it("a crash between the effect and its commit re-executes with the same key, and the receiver applies it once", async () => {
    const call = { url: sink.url, payload: { charge: 100 } };
    const { lease, state, provider, runId } = await startRun(webhookPlan([call]), 300);
    const result = await provider.complete({ system: "", history: state.history, tools: [], maxTokens: 1 });
    const s1 = await commitEvents(pool, lease, state, [{ type: "model_called", payload: { step: 1, ...result } }]);

    // Worker 1 performs the effect, then dies before committing the result.
    await executeExternal(pool, lease, 1, s1.pending[0]!, webhook(), never);
    await sleep(400); // its lease expires

    // Worker 2 takes over and settles the pending call.
    const taken = (await claimRun(pool, "w2", 30_000))!;
    const final = await driveRun({ pool, provider, registry: registry(), log, signal: never }, taken.lease, taken.state);

    expect(final.status).toBe("succeeded");
    expect(sink.deliveries).toHaveLength(2); // at-least-once delivery
    expect(new Set(sink.deliveries.map((d) => d.idemKey)).size).toBe(1); // ...with one key
    expect(sink.applied.size).toBe(1); // exactly-once effect
    const { rows } = await pool.query("SELECT status, attempts FROM tool_calls WHERE run_id = $1", [runId]);
    expect(rows).toEqual([{ status: "completed", attempts: 2 }]);
  });

  it("a worker that lost its lease cannot start an effect", async () => {
    const { lease, state, provider } = await startRun(webhookPlan([{ url: sink.url, payload: {} }]), 200);
    const result = await provider.complete({ system: "", history: state.history, tools: [], maxTokens: 1 });
    const s1 = await commitEvents(pool, lease, state, [{ type: "model_called", payload: { step: 1, ...result } }]);
    await sleep(300);
    await claimRun(pool, "w2", 30_000);

    await expect(executeExternal(pool, lease, 1, s1.pending[0]!, webhook(), never)).rejects.toThrow(LeaseLost);
    expect(sink.deliveries).toHaveLength(0);
  });
});
