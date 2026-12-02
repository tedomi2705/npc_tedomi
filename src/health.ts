import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createLogger, type Logger } from "./logger.ts";

export interface HealthServerOptions {
  host?: string;
  port?: number;
  readTimeoutSeconds?: number;
  isHealthy: () => boolean;
  logger?: Logger;
}

export class HealthServer {
  private readonly host: string;
  private readonly port: number;
  private readonly readTimeoutMs: number;
  private readonly isHealthy: () => boolean;
  private readonly logger: Logger;
  private server: Server | null = null;

  constructor(options: HealthServerOptions) {
    this.host = options.host ?? "0.0.0.0";
    this.port = options.port ?? 8080;
    this.readTimeoutMs = Math.max(
      1,
      Math.round((options.readTimeoutSeconds ?? 2.0) * 1000),
    );
    this.isHealthy = options.isHealthy;
    this.logger = options.logger ?? createLogger("npc.health");
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { host: addr.address, port: addr.port };
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      this.handleRequest(req, res);
    });
    server.requestTimeout = this.readTimeoutMs;
    server.headersTimeout = this.readTimeoutMs;

    server.on("connection", (socket) => {
      socket.setTimeout(this.readTimeoutMs, () => {
        socket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.server = server;
    const addr = server.address() as AddressInfo;
    this.logger.info(`Healthcheck listening on ${addr.address}:${addr.port}`);
    return { host: addr.address, port: addr.port };
  }

  private handleRequest(_req: IncomingMessage, res: ServerResponse): void {
    const healthy = this.isHealthy();
    const statusCode = healthy ? 200 : 503;
    const body = healthy ? "ok\n" : "not ready\n";

    res.writeHead(statusCode, {
      "Content-Type": "text/plain",
      "Content-Length": Buffer.byteLength(body),
      Connection: "close",
    });
    res.end(body);
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    this.server = null;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

export interface HealthWatchdogOptions {
  unreadyExitSeconds?: number;
  checkIntervalMs?: number;
  isReady: () => boolean;
  isClosed: () => boolean;
  onUnreadyTimeout: () => Promise<void> | void;
  now?: () => number;
  logger?: Logger;
}

export class HealthWatchdog {
  private readonly unreadyExitMs: number;
  private readonly checkIntervalMs: number;
  private readonly isReady: () => boolean;
  private readonly isClosed: () => boolean;
  private readonly onUnreadyTimeout: () => Promise<void> | void;
  private readonly now: () => number;
  private readonly logger: Logger;

  private timer: ReturnType<typeof setInterval> | null = null;
  private unreadySince = 0;
  private triggered = false;

  constructor(options: HealthWatchdogOptions) {
    this.unreadyExitMs = (options.unreadyExitSeconds ?? 300) * 1000;
    this.checkIntervalMs = options.checkIntervalMs ?? 10_000;
    this.isReady = options.isReady;
    this.isClosed = options.isClosed;
    this.onUnreadyTimeout = options.onUnreadyTimeout;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? createLogger("npc.watchdog");
  }

  start(): void {
    if (this.timer) {
      return;
    }
    this.unreadySince = this.now();
    this.triggered = false;

    this.timer = setInterval(() => {
      void this.tick();
    }, this.checkIntervalMs);
    this.timer.unref?.();
  }

  async tick(): Promise<void> {
    if (this.triggered || this.isClosed()) {
      this.stop();
      return;
    }

    if (this.isReady()) {
      this.unreadySince = this.now();
      return;
    }

    const elapsedMs = this.now() - this.unreadySince;
    if (elapsedMs >= this.unreadyExitMs) {
      this.triggered = true;
      this.stop();
      this.logger.error(
        `Bot has been unready for ${Math.round(this.unreadyExitMs / 1000)}s; exiting for supervisor restart`,
      );
      await this.onUnreadyTimeout();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
