import type { Usage } from "../events.js";

/** Prices in nano-dollars per token (1e-9 USD), so fractional rates stay integers. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** $X per million tokens is X * 1000 nano-dollars per token. */
const perMTok = (input: number, output: number): Price => ({
  input: input * 1000,
  output: output * 1000,
  cacheRead: input * 100, // cache reads bill at 0.1x input
  cacheWrite: input * 1250, // 5-minute cache writes bill at 1.25x input
});

// Anthropic first-party list prices, per the Claude API model table (checked 2026-12-06).
export const ANTHROPIC_PRICES: Record<string, Price> = {
  "claude-opus-5-5": perMTok(4, 20),
  "claude-sonnet-5-5": perMTok(2, 10),
  "claude-haiku-5-5": perMTok(0.1, 0.5),
  "claude-opus-4-8": perMTok(5, 25),
  "claude-sonnet-5": perMTok(2, 10),
};

/** Rounded up, so accounting never under-reports spend. */
export function costMicroUsd(usage: Usage, price: Price): number {
  const nano =
    usage.inputTokens * price.input +
    usage.outputTokens * price.output +
    usage.cacheReadTokens * price.cacheRead +
    usage.cacheWriteTokens * price.cacheWrite;
  return Math.ceil(nano / 1000);
}
