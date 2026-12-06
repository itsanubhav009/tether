import { describe, expect, it } from "vitest";
import { canonicalJson, InvalidEventSequence, reduce, type RunEvent } from "../src/events.js";

const created: RunEvent = { type: "run_created", payload: { goal: "g", maxSteps: 5, budgetMicroUsd: 1000 } };
const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 };
const call = (step: number, ids: string[]): RunEvent => ({
  type: "model_called",
  payload: {
    step,
    provider: "fake",
    model: "fake-1",
    raw: null,
    text: "",
    toolCalls: ids.map((id) => ({ id, name: "echo", input: {} })),
    stop: ids.length > 0 ? "tool_use" : "end",
    usage,
    costMicroUsd: 7,
  },
});
const result = (step: number, callId: string): RunEvent => ({
  type: "tool_result",
  payload: { step, callId, name: "echo", idemKey: null, output: "ok", isError: false },
});

describe("reduce", () => {
  it("tracks pending tool calls and groups results of one step into one turn", () => {
    const s = reduce([created, call(1, ["a", "b"]), result(1, "a")]);
    expect(s.status).toBe("waiting_tool");
    expect(s.pending.map((c) => c.id)).toEqual(["b"]);
    const s2 = reduce([created, call(1, ["a", "b"]), result(1, "a"), result(1, "b")]);
    expect(s2.status).toBe("running");
    expect(s2.history.map((t) => t.kind)).toEqual(["goal", "assistant", "tool_results"]);
    expect(s2.costMicroUsd).toBe(7);
    expect(s2.tokensIn).toBe(10);
  });

  it("rejects impossible sequences instead of guessing", () => {
    expect(() => reduce([call(1, [])])).toThrow(InvalidEventSequence);
    expect(() => reduce([created, call(2, [])])).toThrow(/step 2 after step 0/);
    expect(() => reduce([created, call(1, ["a"]), call(2, [])])).toThrow(/pending/);
    expect(() => reduce([created, result(0, "x")])).toThrow(InvalidEventSequence);
    const finished: RunEvent = { type: "run_finished", payload: { status: "succeeded", output: "x", error: null } };
    expect(() => reduce([created, finished, call(1, [])])).toThrow(/after the run finished/);
  });

  it("canonicalJson is independent of key insertion order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: [{ f: 1, e: 2 }] } })).toBe(
      canonicalJson({ a: { c: [{ e: 2, f: 1 }], d: 2 }, b: 1 }),
    );
  });
});
