import { Ajv, type ValidateFunction } from "ajv";
import type { ToolSpec } from "../model/provider.js";

export interface ToolContext {
  runId: string;
  step: number;
  /** Set only for external tools: pass it to the downstream system so it can dedupe. */
  idemKey: string | null;
  signal: AbortSignal;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /**
   * pure: no side effects outside Tether, safe to re-run, no idempotency storage.
   * external: changes the world; dispatched exactly once per idempotency key.
   */
  effect: "pure" | "external";
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, { def: ToolDef; validate: ValidateFunction }>();

  constructor(defs: readonly ToolDef[]) {
    const ajv = new Ajv({ allErrors: true, strict: true });
    for (const def of defs) {
      if (this.tools.has(def.name)) throw new Error(`duplicate tool ${def.name}`);
      this.tools.set(def.name, { def, validate: ajv.compile(def.inputSchema) });
    }
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name)?.def;
  }

  /** Model output is untrusted: arguments are validated against the schema before any tool runs. */
  validate(name: string, input: unknown): string | null {
    const entry = this.tools.get(name);
    if (!entry) return `unknown tool "${name}"`;
    if (entry.validate(input)) return null;
    return (entry.validate.errors ?? []).map((e) => `${e.instancePath || "input"} ${e.message}`).join("; ");
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map(({ def }) => ({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
    }));
  }
}
