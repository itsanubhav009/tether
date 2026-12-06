import type { Config } from "./config.js";
import type { Pool } from "./db/pool.js";
import { AnthropicProvider } from "./model/anthropic.js";
import { FakeProvider, stepsPlan } from "./model/fake.js";
import { GeminiProvider } from "./model/gemini.js";
import type { ModelProvider } from "./model/provider.js";
import {
  FsArtifactStore,
  httpGetTool,
  S3ArtifactStore,
  sendWebhookTool,
  sqlQueryTool,
  writeFileTool,
} from "./tools/builtin.js";
import { ToolRegistry, type ToolDef } from "./tools/registry.js";

export function buildProvider(config: Config, env: NodeJS.ProcessEnv = process.env): ModelProvider {
  switch (config.provider) {
    case "anthropic":
      return new AnthropicProvider({ model: env.ANTHROPIC_MODEL || undefined });
    case "gemini": {
      if (!env.GEMINI_API_KEY) throw new Error("PROVIDER=gemini needs GEMINI_API_KEY");
      return new GeminiProvider({ apiKey: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || undefined });
    }
    case "fake": {
      // The fake agent is configured from the environment so separate worker processes
      // (the resume and chaos tests) all run the same deterministic agent.
      const steps = Number(env.FAKE_STEPS ?? 3);
      const tool = env.FAKE_TOOL ?? "write_file";
      const args = JSON.parse(env.FAKE_TOOL_ARGS ?? '{"path":"step-{step}.txt","content":"step {step}"}') as Record<
        string,
        unknown
      >;
      const withStep = (step: number) =>
        JSON.parse(JSON.stringify(args).replaceAll("{step}", String(step))) as Record<string, unknown>;
      return new FakeProvider({
        plan: stepsPlan(steps, tool, withStep),
        callLogPath: env.FAKE_CALL_LOG || undefined,
        latencyMs: env.FAKE_LATENCY_MS ? Number(env.FAKE_LATENCY_MS) : undefined,
      });
    }
  }
}

export function buildRegistry(config: Config, pool: Pool): ToolRegistry {
  const store =
    config.artifactStore === "s3"
      ? new S3ArtifactStore(config.s3Bucket ?? raise("ARTIFACT_STORE=s3 needs S3_BUCKET"))
      : new FsArtifactStore(config.artifactDir);
  const tools: ToolDef[] = [
    httpGetTool({ allowPrivateNetwork: config.allowPrivateNetwork }),
    sqlQueryTool(pool),
    writeFileTool(store),
  ];
  if (config.webhookSigningSecret) {
    tools.push(sendWebhookTool({ secret: config.webhookSigningSecret, allowPrivateNetwork: config.allowPrivateNetwork }));
  }
  return new ToolRegistry(tools);
}

function raise(msg: string): never {
  throw new Error(msg);
}
