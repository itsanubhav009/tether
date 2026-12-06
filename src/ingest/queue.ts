import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Pool } from "../db/pool.js";
import type { Logger } from "../log.js";
import { createRun } from "../store.js";

export interface QueueMessage {
  id: string;
  body: string;
  receipt: string;
}

/** The two operations the ingester needs from a queue with at-least-once delivery. */
export interface Queue {
  receive(signal: AbortSignal): Promise<QueueMessage[]>;
  delete(receipt: string): Promise<void>;
}

export class SqsQueue implements Queue {
  constructor(
    private readonly queueUrl: string,
    private readonly client = new SQSClient({}),
  ) {}

  async receive(signal: AbortSignal): Promise<QueueMessage[]> {
    const out = await this.client.send(
      new ReceiveMessageCommand({ QueueUrl: this.queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 20 }),
      { abortSignal: signal },
    );
    return (out.Messages ?? []).map((m) => ({ id: m.MessageId!, body: m.Body ?? "", receipt: m.ReceiptHandle! }));
  }

  async delete(receipt: string): Promise<void> {
    await this.client.send(new DeleteMessageCommand({ QueueUrl: this.queueUrl, ReceiptHandle: receipt }));
  }
}

export interface EnqueueRequest {
  goal: string;
  budgetUsd: number;
  maxSteps?: number;
}

export function parseRequest(body: string): EnqueueRequest {
  const v = JSON.parse(body) as Partial<EnqueueRequest>;
  if (typeof v.goal !== "string" || v.goal.trim() === "") throw new Error("goal must be a non-empty string");
  if (typeof v.budgetUsd !== "number" || !(v.budgetUsd > 0) || v.budgetUsd > 100) {
    throw new Error("budgetUsd must be a number in (0, 100]");
  }
  if (v.maxSteps !== undefined && (!Number.isInteger(v.maxSteps) || v.maxSteps < 1 || v.maxSteps > 200)) {
    throw new Error("maxSteps must be an integer in [1, 200]");
  }
  return { goal: v.goal, budgetUsd: v.budgetUsd, maxSteps: v.maxSteps };
}

/**
 * Turns queue messages into runs. The run is created before the message is deleted, so a
 * crash in between redelivers the message; the external id (the message id) maps the
 * redelivery to the run that already exists. A malformed message is not deleted: after
 * the queue's maxReceiveCount it moves to the dead-letter queue for a human to look at.
 */
export async function ingestBatch(pool: Pool, queue: Queue, log: Logger, signal: AbortSignal): Promise<number> {
  let created = 0;
  for (const m of await queue.receive(signal)) {
    let req: EnqueueRequest;
    try {
      req = parseRequest(m.body);
    } catch (err) {
      log.warn({ message_id: m.id, err: (err as Error).message }, "rejected message; leaving it for the dead-letter queue");
      continue;
    }
    const runId = await createRun(pool, {
      goal: req.goal,
      maxSteps: req.maxSteps,
      budgetMicroUsd: Math.round(req.budgetUsd * 1_000_000),
      externalId: `sqs:${m.id}`,
    });
    await queue.delete(m.receipt);
    log.info({ message_id: m.id, run_id: runId }, "enqueued run from queue");
    created++;
  }
  return created;
}
