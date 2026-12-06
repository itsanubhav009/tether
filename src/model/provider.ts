import type { StopReason, ToolCall, Turn, Usage } from "../events.js";

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelRequest {
  system: string;
  history: readonly Turn[];
  tools: readonly ToolSpec[];
  maxTokens: number;
  signal?: AbortSignal;
}

export interface ModelResult {
  provider: string;
  model: string;
  /** Provider-native assistant content, replayed verbatim on later calls to the same provider. */
  raw: unknown;
  text: string;
  toolCalls: ToolCall[];
  stop: StopReason;
  usage: Usage;
  costMicroUsd: number;
}

/**
 * The only thing the runtime knows about a model. Every provider is stateless: the full
 * history comes in on every call, rebuilt from the event log, which is what makes a
 * resumed run indistinguishable from one that never crashed.
 */
export interface ModelProvider {
  readonly name: string;
  complete(req: ModelRequest): Promise<ModelResult>;
}
