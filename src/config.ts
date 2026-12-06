/** All runtime configuration comes from the environment, read once, in one place. */
export interface Config {
  /** Undefined means "use the PG* environment variables" (PGHOST, PGUSER, PGPASSWORD...), as on ECS. */
  databaseUrl: string | undefined;
  provider: "fake" | "anthropic" | "gemini";
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
  webhookSigningSecret: string;
  allowPrivateNetwork: boolean;
  artifactStore: "fs" | "s3";
  artifactDir: string;
  s3Bucket: string | undefined;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL || undefined;
  if (!databaseUrl && !env.PGHOST) throw new Error("set DATABASE_URL, or PGHOST and the other PG* variables");
  const provider = (env.PROVIDER ?? "fake") as Config["provider"];
  if (!["fake", "anthropic", "gemini"].includes(provider)) throw new Error(`unknown PROVIDER "${provider}"`);
  const leaseMs = int("LEASE_MS", 30_000);
  const heartbeatMs = int("HEARTBEAT_MS", 5_000);
  if (heartbeatMs * 2 > leaseMs) {
    throw new Error("HEARTBEAT_MS must be at most half of LEASE_MS, or one slow heartbeat loses the lease");
  }
  const artifactStore = (env.ARTIFACT_STORE ?? "fs") as Config["artifactStore"];
  return {
    databaseUrl,
    provider,
    leaseMs,
    heartbeatMs,
    pollMs: int("POLL_MS", 500),
    webhookSigningSecret: env.WEBHOOK_SIGNING_SECRET ?? "",
    allowPrivateNetwork: env.ALLOW_PRIVATE_NETWORK === "true",
    artifactStore,
    artifactDir: env.ARTIFACT_DIR ?? "./artifacts",
    s3Bucket: env.S3_BUCKET || undefined,
  };
}
