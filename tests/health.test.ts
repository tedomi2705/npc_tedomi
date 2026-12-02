import { createConnection } from "node:net";
import { describe, expect, test } from "bun:test";
import { HealthServer, HealthWatchdog } from "../src/health.ts";

describe("HealthServer", () => {
  test("returns 200 when healthy and 503 when unready", async () => {
    let healthy = true;
    const server = new HealthServer({
      host: "127.0.0.1",
      port: 0,
      isHealthy: () => healthy,
    });
    const { port } = await server.start();

    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toBe("ok\n");

      healthy = false;
      const badRes = await fetch(`http://127.0.0.1:${port}/health`);
      expect(badRes.status).toBe(503);
      expect(await badRes.text()).toBe("not ready\n");
    } finally {
      await server.close();
    }
  });

  test("closes stalled socket cleanly on read timeout", async () => {
    const server = new HealthServer({
      host: "127.0.0.1",
      port: 0,
      readTimeoutSeconds: 0.05,
      isHealthy: () => true,
    });
    const { port } = await server.start();

    try {
      const closed = await new Promise<boolean>((resolve, reject) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.on("close", () => resolve(true));
        socket.on("error", (err) => reject(err));
      });
      expect(closed).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe("HealthWatchdog", () => {
  test("triggers onUnreadyTimeout after continuous unreadiness", async () => {
    let currentTime = 1_000_000;
    let ready = false;
    let closed = false;
    let timedOut = 0;

    const watchdog = new HealthWatchdog({
      unreadyExitSeconds: 300,
      checkIntervalMs: 10_000,
      isReady: () => ready,
      isClosed: () => closed,
      now: () => currentTime,
      onUnreadyTimeout: () => {
        timedOut += 1;
      },
    });

    watchdog.start();
    currentTime += 200_000;
    await watchdog.tick();
    expect(timedOut).toBe(0);

    // Becoming ready resets the timer
    ready = true;
    await watchdog.tick();
    ready = false;

    currentTime += 250_000;
    await watchdog.tick();
    expect(timedOut).toBe(0);

    currentTime += 50_000;
    await watchdog.tick();
    expect(timedOut).toBe(1);

    closed = true;
    watchdog.stop();
  });
});
