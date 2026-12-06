import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ToolCall, Turn } from "../events.js";
import { costMicroUsd, type Price } from "./pricing.js";
import type { ModelProvider, ModelRequest, ModelResult } from "./provider.js";

export interface FakeStep {
  text: string;
  toolCalls: Omit<ToolCall, "id">[];
}

/** Decides the next step from the history alone, so the fake is as stateless as a real model. */
export type FakePlan = (history: readonly Turn[]) => FakeStep;

export const FAKE_PRICE: Price = { input: 3000, output: 15000, cacheRead: 0, cacheWrite: 0 };

export interface FakeOptions {
  plan: FakePlan;
  /** If set, one line is appended per call when the call starts: an in-flight call counts as spent. */
  callLogPath?: string;
  latencyMs?: number;
}

/**
 * Deterministic stand-in for a model: same history in, same result out. Usage grows with
 * history length the way real input tokens do, so cost accounting is exercised for real.
 */
export class FakeProvider implements ModelProvider {
  readonly name = "fake";
  calls = 0;

  constructor(private readonly opts: FakeOptions) {}

  async complete(req: ModelRequest): Promise<ModelResult> {
    this.calls++;
    if (this.opts.callLogPath) appendFileSync(this.opts.callLogPath, `${process.pid}\n`);
    if (this.opts.latencyMs) await sleep(this.opts.latencyMs, undefined, { signal: req.signal });
    req.signal?.throwIfAborted();

    const step = this.opts.plan(req.history);
    const toolCalls = step.toolCalls.map((c, i) => ({ ...c, id: `call_${assistantTurns(req.history) + 1}_${i}` }));
    const usage = {
      inputTokens: 100 + 20 * req.history.length,
      outputTokens: 40 + 10 * toolCalls.length,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    return {
      provider: this.name,
      model: "fake-1",
      raw: { text: step.text, toolCalls },
      text: step.text,
      toolCalls,
      stop: toolCalls.length > 0 ? "tool_use" : "end",
      usage,
      costMicroUsd: costMicroUsd(usage, FAKE_PRICE),
    };
  }
}

export function assistantTurns(history: readonly Turn[]): number {
  return history.filter((t) => t.kind === "assistant").length;
}

/**
 * An agent that takes exactly `steps` model calls: calls 1..steps-1 each request one
 * tool call, and call `steps` answers with no tool call.
 */
export function stepsPlan(steps: number, tool: string, argsFor: (step: number) => Record<string, unknown>): FakePlan {
  return (history) => {
    const step = assistantTurns(history) + 1;
    if (step >= steps) return { text: `done after ${step} steps`, toolCalls: [] };
    return { text: `step ${step}`, toolCalls: [{ name: tool, input: argsFor(step) }] };
  };
}
