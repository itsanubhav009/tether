import { pino, type Logger } from "pino";

/** JSON logs with a severity level on every line; callers bind run_id via child(). */
export const rootLogger: Logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: "tether" },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ severity: label.toUpperCase() }) },
});

export type { Logger };
