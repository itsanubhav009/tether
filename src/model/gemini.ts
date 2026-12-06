import type { StopReason, Turn } from "../events.js";
import { costMicroUsd, type Price } from "./pricing.js";
import type { ModelProvider, ModelRequest, ModelResult, ToolSpec } from "./provider.js";

/**
 * Google Gemini over its REST API. It exists so the runtime can be demonstrated live on
 * Gemini's free tier at zero cost. The price defaults to zero because free-tier calls
 * are not billed; set GEMINI_PRICE_* if you use a paid tier.
 */
interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
  thoughtSignature?: string;
  thought?: boolean;
}
interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}
export interface GeminiResponse {
  candidates?: { content?: GeminiContent; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
}

export interface GeminiOptions {
  apiKey: string;
  model?: string;
  price?: Price;
  fetchImpl?: typeof fetch;
}

export class GeminiProvider implements ModelProvider {
  readonly name = "gemini";
  private readonly model: string;

  constructor(private readonly opts: GeminiOptions) {
    this.model = opts.model ?? "gemini-2.5-flash";
  }

  async complete(req: ModelRequest): Promise<ModelResult> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`;
    const res = await (this.opts.fetchImpl ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: req.system }] },
        contents: toGeminiContents(req.history),
        tools: [{ functionDeclarations: req.tools.map(toGeminiFunction) }],
        generationConfig: { maxOutputTokens: req.maxTokens },
      }),
      signal: req.signal,
    });
    if (!res.ok) throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 500)}`);
    return fromGeminiResponse((await res.json()) as GeminiResponse, this.model, this.opts.price ?? ZERO);
  }
}

const ZERO: Price = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Gemini's schema dialect is an OpenAPI subset that rejects additionalProperties. */
export function toGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  if (schema === null || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema as Record<string, unknown>)
      .filter(([k]) => k !== "additionalProperties" && k !== "$schema")
      .map(([k, v]) => [k, toGeminiSchema(v)]),
  );
}

function toGeminiFunction(t: ToolSpec) {
  return { name: t.name, description: t.description, parameters: toGeminiSchema(t.inputSchema) };
}

export function toGeminiContents(history: readonly Turn[]): GeminiContent[] {
  return history.map((turn): GeminiContent => {
    switch (turn.kind) {
      case "goal":
        return { role: "user", parts: [{ text: turn.text }] };
      case "assistant":
        // Verbatim parts keep thought signatures, which Gemini requires back on later turns.
        if (turn.provider === "gemini") return { role: "model", parts: turn.raw as GeminiPart[] };
        return {
          role: "model",
          parts: [
            ...(turn.text ? [{ text: turn.text }] : []),
            ...turn.toolCalls.map((c) => ({ functionCall: { name: c.name, args: c.input } })),
          ],
        };
      case "tool_results":
        return {
          role: "user",
          parts: turn.results.map((r) => ({
            functionResponse: { name: r.name, response: r.isError ? { error: r.output } : { result: r.output } },
          })),
        };
    }
  });
}

export function fromGeminiResponse(body: GeminiResponse, model: string, price: Price): ModelResult {
  const candidate = body.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  const text = parts
    .filter((p) => p.text !== undefined && !p.thought)
    .map((p) => p.text)
    .join("");
  const toolCalls = parts
    .filter((p) => p.functionCall)
    .map((p, i) => ({ id: p.functionCall!.id ?? `fc_${i}`, name: p.functionCall!.name, input: p.functionCall!.args ?? {} }));
  const u = body.usageMetadata ?? {};
  const cached = u.cachedContentTokenCount ?? 0;
  const usage = {
    inputTokens: (u.promptTokenCount ?? 0) - cached,
    // Thinking tokens are billed as output.
    outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
  return {
    provider: "gemini",
    model: body.modelVersion ?? model,
    raw: parts,
    text,
    toolCalls,
    stop: mapFinish(candidate?.finishReason, toolCalls.length > 0),
    usage,
    costMicroUsd: costMicroUsd(usage, price),
  };
}

function mapFinish(reason: string | undefined, hasCalls: boolean): StopReason {
  switch (reason) {
    case "STOP":
      return hasCalls ? "tool_use" : "end";
    case "MAX_TOKENS":
      return "max_tokens";
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
    case "BLOCKLIST":
    case "SPII":
      return "refusal";
    default:
      throw new Error(`unexpected Gemini finishReason ${reason}`);
  }
}
