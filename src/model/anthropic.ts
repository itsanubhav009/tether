import Anthropic from "@anthropic-ai/sdk";
import type { StopReason, Turn } from "../events.js";
import { ANTHROPIC_PRICES, costMicroUsd } from "./pricing.js";
import type { ModelProvider, ModelRequest, ModelResult, ToolSpec } from "./provider.js";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;

export interface AnthropicOptions {
  client?: Anthropic;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Server-side refusal fallback ("default" routes by refusal category). Set false to turn off. */
  fallbacks?: boolean;
}

/**
 * Claude via the official SDK. Uses the beta endpoint only for server-side refusal
 * fallbacks. Non-streaming, so a declined partial is omitted by the API and the
 * returned content can be echoed back verbatim on the next call.
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  private readonly model: string;

  constructor(private readonly opts: AnthropicOptions = {}) {
    this.client = opts.client ?? new Anthropic();
    this.model = opts.model ?? "claude-opus-5-5";
  }

  async complete(req: ModelRequest): Promise<ModelResult> {
    const fallbacks = this.opts.fallbacks ?? true;
    const response = await this.client.beta.messages.create(
      {
        model: this.model,
        max_tokens: req.maxTokens,
        system: req.system,
        messages: toAnthropicMessages(req.history),
        tools: req.tools.map(toAnthropicTool),
        output_config: { effort: this.opts.effort ?? "medium" },
        // Top-level auto-caching: the growing history prefix is re-read at 0.1x on every step.
        cache_control: { type: "ephemeral" },
        ...(fallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      },
      { signal: req.signal },
    );
    return fromAnthropicResponse(response, this.model);
  }
}

export function toAnthropicTool(t: ToolSpec): Anthropic.Beta.BetaTool {
  return { name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema };
}

export function toAnthropicMessages(history: readonly Turn[]): MessageParam[] {
  return history.map((turn): MessageParam => {
    switch (turn.kind) {
      case "goal":
        return { role: "user", content: turn.text };
      case "assistant":
        if (turn.provider === "anthropic") return { role: "assistant", content: turn.raw as ContentBlockParam[] };
        // History written by another provider: rebuild neutral blocks from the parsed fields.
        return {
          role: "assistant",
          content: [
            ...(turn.text ? [{ type: "text" as const, text: turn.text }] : []),
            ...turn.toolCalls.map((c) => ({ type: "tool_use" as const, id: c.id, name: c.name, input: c.input })),
          ],
        };
      case "tool_results":
        return {
          role: "user",
          // All results of one step go back in a single user message.
          content: turn.results.map((r) => ({
            type: "tool_result" as const,
            tool_use_id: r.callId,
            content: typeof r.output === "string" ? r.output : JSON.stringify(r.output),
            is_error: r.isError,
          })),
        };
    }
  });
}

export function fromAnthropicResponse(response: Anthropic.Beta.BetaMessage, requestedModel: string): ModelResult {
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const toolCalls = response.content
    .filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use")
    .map((b) => ({ id: b.id, name: b.name, input: b.input as Record<string, unknown> }));
  const usage = {
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
  };
  // A fallback may have served the request; bill at the model that answered when we know its price.
  const price = ANTHROPIC_PRICES[response.model] ?? ANTHROPIC_PRICES[requestedModel];
  if (!price) throw new Error(`no price for model ${response.model}; add it to ANTHROPIC_PRICES`);
  return {
    provider: "anthropic",
    model: response.model,
    raw: response.content,
    text,
    toolCalls,
    stop: mapStop(response.stop_reason),
    usage,
    costMicroUsd: costMicroUsd(usage, price),
  };
}

function mapStop(reason: string | null): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "end";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      // pause_turn only happens with server tools, which Tether does not declare.
      throw new Error(`unexpected stop_reason ${reason}`);
  }
}
