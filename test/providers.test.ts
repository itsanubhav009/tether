import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import type { Turn } from "../src/events.js";
import { fromAnthropicResponse, toAnthropicMessages } from "../src/model/anthropic.js";
import { fromGeminiResponse, toGeminiContents, toGeminiSchema } from "../src/model/gemini.js";
import { ANTHROPIC_PRICES, costMicroUsd } from "../src/model/pricing.js";

const anthropicContent = [
  { type: "thinking", thinking: "", signature: "sig-abc" },
  { type: "text", text: "Writing it." },
  { type: "tool_use", id: "toolu_1", name: "write_file", input: { path: "a.txt", content: "hi" } },
];

describe("Anthropic mapping", () => {
  it("parses a tool_use response and prices it from the model table", () => {
    const r = fromAnthropicResponse(
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: anthropicContent,
        stop_reason: "tool_use",
        usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 },
      } as unknown as Anthropic.Beta.BetaMessage,
      "claude-opus-5-5",
    );
    expect(r.stop).toBe("tool_use");
    expect(r.text).toBe("Writing it.");
    expect(r.toolCalls).toEqual([{ id: "toolu_1", name: "write_file", input: { path: "a.txt", content: "hi" } }]);
    // 1000*$4/M + 200*$20/M + 5000*$0.40/M = 4000 + 4000 + 2000 micro-dollars
    expect(r.costMicroUsd).toBe(10_000);
  });

  it("replays its own content verbatim, including thinking signatures, and groups tool results", () => {
    const history: Turn[] = [
      { kind: "goal", text: "do it" },
      { kind: "assistant", provider: "anthropic", raw: anthropicContent, text: "Writing it.", toolCalls: [] },
      {
        kind: "tool_results",
        step: 1,
        results: [
          { callId: "toolu_1", name: "write_file", output: { key: "k" }, isError: false },
          { callId: "toolu_2", name: "write_file", output: "boom", isError: true },
        ],
      },
    ];
    const messages = toAnthropicMessages(history);
    expect(messages[1]).toEqual({ role: "assistant", content: anthropicContent });
    expect(messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: '{"key":"k"}', is_error: false },
        { type: "tool_result", tool_use_id: "toolu_2", content: "boom", is_error: true },
      ],
    });
  });
});

describe("Gemini mapping", () => {
  it("strips schema keywords Gemini rejects", () => {
    expect(
      toGeminiSchema({ type: "object", additionalProperties: false, properties: { a: { type: "object", additionalProperties: false } } }),
    ).toEqual({ type: "object", properties: { a: { type: "object" } } });
  });

  it("parses function calls, counts thinking tokens as output, and keeps thought signatures for replay", () => {
    const parts = [{ functionCall: { name: "http_get", args: { url: "https://example.com" } }, thoughtSignature: "ts1" }];
    const r = fromGeminiResponse(
      {
        candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, thoughtsTokenCount: 30 },
      },
      "gemini-2.5-flash",
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    );
    expect(r.stop).toBe("tool_use");
    expect(r.usage.outputTokens).toBe(40);
    expect(r.costMicroUsd).toBe(0);
    const replay = toGeminiContents([{ kind: "assistant", provider: "gemini", raw: r.raw, text: "", toolCalls: r.toolCalls }]);
    expect(replay[0]!.parts[0]!.thoughtSignature).toBe("ts1");
  });
});

describe("pricing", () => {
  it("rounds up to the next micro-dollar", () => {
    expect(costMicroUsd({ inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, ANTHROPIC_PRICES["claude-haiku-5-5"]!)).toBe(1);
  });
});
