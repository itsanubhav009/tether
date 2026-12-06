import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { signWebhook } from "../src/tools/builtin.js";

export interface Delivery {
  idemKey: string;
  body: unknown;
  signatureValid: boolean;
}

/**
 * A webhook receiver that behaves the way a well-built one should: it verifies the
 * signature and applies each idempotency key once. `deliveries` counts every request
 * (at-least-once); `applied` counts distinct effects (what the business sees).
 */
export class WebhookSink {
  readonly deliveries: Delivery[] = [];
  readonly applied = new Map<string, unknown>();
  private server: Server | null = null;
  url = "";

  constructor(private readonly secret: string) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const ts = String(req.headers["x-tether-timestamp"] ?? "");
        const idemKey = String(req.headers["idempotency-key"] ?? "");
        const signatureValid = req.headers["x-tether-signature"] === signWebhook(this.secret, ts, raw);
        const body = raw ? JSON.parse(raw) : null;
        this.deliveries.push({ idemKey, body, signatureValid });
        if (signatureValid && !this.applied.has(idemKey)) this.applied.set(idemKey, body);
        res.writeHead(signatureValid ? 200 : 401).end();
      });
    });
    await new Promise<void>((r) => this.server!.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/hook`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()));
  }
}
