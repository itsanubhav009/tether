import { setTimeout as sleep } from "node:timers/promises";
import { driveRun } from "../agent/loop.js";
import type { Pool } from "../db/pool.js";
import { TERMINAL, type RunState } from "../events.js";
import {
  claimRun,
  heartbeat,
  LeaseLost,
  markWorkerStopped,
  registerWorker,
  releaseLease,
  touchWorker,
  type Lease,
} from "../lease.js";
import type { Logger } from "../log.js";
import type { ModelProvider } from "../model/provider.js";
import type { ToolRegistry } from "../tools/registry.js";

export interface WorkerOptions {
  id: string;
  pool: Pool;
  provider: ModelProvider;
  registry: ToolRegistry;
  log: Logger;
  leaseMs: number;
  heartbeatMs: number;
  pollMs: number;
  maxAttempts?: number;
  maxTokensPerCall?: number;
}

/** Claims runs one at a time and drives each to completion, heartbeating its lease meanwhile. */
export class Worker {
  private stopping = false;
  private loopDone: Promise<void> | null = null;
  private readonly idle = new AbortController();

  constructor(private readonly o: WorkerOptions) {}

  async start(): Promise<void> {
    await registerWorker(this.o.pool, this.o.id);
    this.loopDone = this.loop();
  }

  /** Graceful: the current step finishes and commits, then the lease is released. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.idle.abort();
    await this.loopDone;
    await markWorkerStopped(this.o.pool, this.o.id);
  }

  private async loop(): Promise<void> {
    while (!this.stopping) {
      let claimed: { lease: Lease; state: RunState } | null = null;
      try {
        claimed = await claimRun(this.o.pool, this.o.id, this.o.leaseMs);
      } catch (err) {
        this.o.log.error({ err }, "claim failed");
      }
      if (!claimed) {
        await sleep(this.o.pollMs, undefined, { signal: this.idle.signal }).catch(() => undefined);
        continue;
      }
      await this.drive(claimed.lease, claimed.state);
    }
  }

  private async drive(lease: Lease, state: RunState): Promise<void> {
    const leaseAbort = new AbortController();
    const log = this.o.log.child({ run_id: lease.runId });
    const stopBeat = new AbortController();
    const beat = (async () => {
      while (!stopBeat.signal.aborted) {
        const woke = await sleep(this.o.heartbeatMs, true, { signal: stopBeat.signal }).catch(() => false);
        if (!woke) break;
        try {
          if (!(await heartbeat(this.o.pool, lease, this.o.leaseMs))) {
            leaseAbort.abort(new LeaseLost(lease));
            break;
          }
          await touchWorker(this.o.pool, this.o.id);
        } catch (err) {
          log.warn({ err }, "heartbeat failed; will retry");
        }
      }
    })();

    let final: RunState | null = null;
    try {
      final = await driveRun(
        {
          pool: this.o.pool,
          provider: this.o.provider,
          registry: this.o.registry,
          log: this.o.log,
          signal: leaseAbort.signal,
          shouldStop: () => this.stopping,
          maxAttempts: this.o.maxAttempts,
          maxTokensPerCall: this.o.maxTokensPerCall,
        },
        lease,
        state,
      );
      log.info({ status: final.status, steps: final.stepCount }, TERMINAL.has(final.status) ? "run finished" : "run paused");
    } catch (err) {
      if (err instanceof LeaseLost || leaseAbort.signal.aborted) log.warn("lease lost; abandoning run");
      // Any other error (provider outage, bad response): keep the lease and let it expire,
      // which retries the run after LEASE_MS. That is the backoff; maxAttempts bounds it.
      else log.error({ err }, "run step failed; lease will expire and the run will be retried");
    } finally {
      stopBeat.abort();
      await beat;
    }
    if (final && !TERMINAL.has(final.status)) await releaseLease(this.o.pool, lease);
  }
}
