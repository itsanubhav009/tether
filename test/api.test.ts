import { CreateQueueCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { pino } from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { driveRun } from "../src/agent/loop.js";
import type { Pool } from "../src/db/pool.js";
import { canonicalJson } from "../src/events.js";
import { ingestBatch, SqsQueue, type Queue, type QueueMessage } from "../src/ingest/queue.js";
import { claimRun, LeaseLost } from "../src/lease.js";
import { FakeProvider, stepsPlan } from "../src/model/fake.js";
import { replayRun } from "../src/replay.js";
import { cancelRun, createRun, loadEvents } from "../src/store.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { waitFor } from "./spawn.js";
import { resetDb, testPool } from "./helpers.js";

let pool: Pool;
const log = pino({ level: "silent" });
beforeAll(async () => {
  pool = await testPool();
});
afterAll(async () => {
  await pool.end();
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("enqueue and cancel (P7)", () => {
  it("ten concurrent enqueues with one external id create one run with one run_created event", async () => {
    const ids = await Promise.all(
      Array.from({ length: 10 }, () => createRun(pool, { goal: "g", budgetMicroUsd: 1, externalId: "ext-1" })),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await loadEvents(pool, ids[0]!)).toHaveLength(1);
  });

  it("cancelling a running run fences out its worker and keeps the log and projection consistent", async () => {
    const runId = await createRun(pool, { goal: "slow", budgetMicroUsd: 10_000_000 });
    const { lease, state } = (await claimRun(pool, "w", 30_000))!;
    const provider = new FakeProvider({ plan: stepsPlan(50, "noop", () => ({})), latencyMs: 100 });
    const registry = new ToolRegistry([
      { name: "noop", description: "does nothing", effect: "pure", inputSchema: { type: "object" }, run: async () => "ok" },
    ]);
    const driving = driveRun({ pool, provider, registry, log, signal: new AbortController().signal }, lease, state);
    await waitFor(async () => provider.calls >= 2, 10_000);

    expect(await cancelRun(pool, runId, "user pressed stop")).toBe(true);
    await expect(driving).rejects.toThrow(LeaseLost);
    expect(await cancelRun(pool, runId)).toBe(false);

    const replay = await replayRun(pool, runId);
    expect(replay.final.status).toBe("cancelled");
    expect(replay.final.error).toBe("user pressed stop");
    const { rows } = await pool.query("SELECT status, error, lease_owner, step_count FROM runs WHERE id = $1", [runId]);
    expect(rows[0]).toEqual({ status: "cancelled", error: "user pressed stop", lease_owner: null, step_count: replay.final.stepCount });
    expect(canonicalJson(replay.final)).toBe(canonicalJson((await replayRun(pool, runId)).final));
  });
});

/** At-least-once queue: a message stays until deleted, and the first delete can fail like a crash. */
class FlakyQueue implements Queue {
  messages: QueueMessage[] = [];
  failNextDelete = false;
  receive = async () => [...this.messages];
  delete = async (receipt: string) => {
    if (this.failNextDelete) {
      this.failNextDelete = false;
      throw new Error("crashed before delete");
    }
    this.messages = this.messages.filter((m) => m.receipt !== receipt);
  };
}

describe("SQS ingest (P7)", () => {
  const signal = new AbortController().signal;

  it("a message redelivered after a crash maps to the run it already created", async () => {
    const q = new FlakyQueue();
    q.messages.push({ id: "m1", receipt: "r1", body: JSON.stringify({ goal: "from queue", budgetUsd: 0.5 }) });
    q.failNextDelete = true;
    await expect(ingestBatch(pool, q, log, signal)).rejects.toThrow("crashed before delete");
    expect(await ingestBatch(pool, q, log, signal)).toBe(1);
    const { rows } = await pool.query("SELECT goal, budget_micro_usd, external_id FROM runs");
    expect(rows).toEqual([{ goal: "from queue", budget_micro_usd: 500_000, external_id: "sqs:m1" }]);
    expect(q.messages).toHaveLength(0);
  });

  it("leaves a malformed message on the queue for the dead-letter queue", async () => {
    const q = new FlakyQueue();
    q.messages.push({ id: "bad", receipt: "rb", body: JSON.stringify({ goal: "", budgetUsd: 999 }) });
    expect(await ingestBatch(pool, q, log, signal)).toBe(0);
    expect(q.messages).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM runs")).rowCount).toBe(0);
  });

  it.runIf(process.env.SQS_ENDPOINT)("ingests from a real SQS-compatible queue", async () => {
    const client = new SQSClient({
      endpoint: process.env.SQS_ENDPOINT,
      region: "us-east-1",
      credentials: { accessKeyId: "x", secretAccessKey: "x" },
    });
    const { QueueUrl } = await client.send(new CreateQueueCommand({ QueueName: `tether-test-${Date.now()}` }));
    await client.send(new SendMessageCommand({ QueueUrl, MessageBody: JSON.stringify({ goal: "via sqs", budgetUsd: 1 }) }));
    const queue = new SqsQueue(QueueUrl!, client);
    expect(await ingestBatch(pool, queue, log, signal)).toBe(1);
    const { rows } = await pool.query("SELECT goal FROM runs");
    expect(rows).toEqual([{ goal: "via sqs" }]);
  });
});
