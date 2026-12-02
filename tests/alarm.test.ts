import { describe, expect, test } from "bun:test";
import { createCommandContext } from "../src/commands/types.ts";
import {
  AlarmManager,
  type AlarmRecord,
  AlarmStore,
  formatAlarmListTarget,
  parseAlarmDuration,
  parseAlarmRecord,
  serializeAlarmRecord,
} from "../src/modules/alarm/index.ts";
import type { RedisLike } from "../src/utils/redis.ts";
import {
  MAX_TIMEOUT_MS,
  type TimerClock,
  type TimerHandle,
} from "../src/utils/timer.ts";

class FakeAlarmRedis implements RedisLike {
  data = new Map<string, string>();
  closed = false;
  failHgetall = false;

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.data.set(k, v);
    }
  }

  async ping(): Promise<string> {
    return "PONG";
  }

  async hgetall(): Promise<Record<string, string>> {
    if (this.failHgetall) {
      throw new Error("redis unreachable");
    }
    return Object.fromEntries(this.data.entries());
  }

  async hget(_key: string, field: string): Promise<string | null> {
    return this.data.get(field) ?? null;
  }

  async hset(_key: string, field: string, value: string): Promise<number> {
    this.data.set(field, value);
    return 1;
  }

  async hdel(_key: string, field: string): Promise<number> {
    return this.data.delete(field) ? 1 : 0;
  }

  async hexists(_key: string, field: string): Promise<number> {
    return this.data.has(field) ? 1 : 0;
  }

  async quit(): Promise<string> {
    this.closed = true;
    return "OK";
  }
}

class FakeTimerClock implements TimerClock {
  private currentMs: number;
  private nextId = 1;
  readonly scheduledDelays: number[] = [];
  private timers = new Map<number, { fireAt: number; fn: () => void }>();

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.scheduledDelays.push(ms);
    this.timers.set(id, { fireAt: this.currentMs + ms, fn });
    return id as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers.delete(handle as unknown as number);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestTime = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.fireAt <= target && entry.fireAt < earliestTime) {
          earliestTime = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = entry.fireAt;
      entry.fn();
      await Promise.resolve();
      await Promise.resolve();
    }
    this.currentMs = target;
  }
}

function makeAlarmTestContext(
  initial: Record<string, string> = {},
  clock?: TimerClock,
) {
  const fakeRedis = new FakeAlarmRedis(initial);
  const store = new AlarmStore({ redisClient: fakeRedis, key: "test:alarms" });
  const cache = new Map<string, unknown>();
  const fetched: Record<string, () => Promise<unknown>> = {};

  const client = {
    channels: {
      cache: {
        get: (id: string) => cache.get(id),
      },
      fetch: async (id: string) => {
        if (id in fetched) {
          return fetched[id]();
        }
        throw Object.assign(new Error("unknown channel"), { status: 404 });
      },
    },
  };

  const manager = new AlarmManager(client, { store, clock });
  return { fakeRedis, store, cache, fetched, client, manager };
}

function makeFakeCmdCtx(authorId: string) {
  const replies: unknown[] = [];
  const msg = {
    author: { id: authorId } as never,
    channel: { id: "10" } as never,
    guild: null,
    guildId: null,
    member: null,
    inGuild: () => false,
    reply: async (opts: unknown) => {
      replies.push(opts);
      return opts;
    },
  };
  const cmd = {
    name: "alarm",
    qualifiedName: "alarm",
    category: "Alarm" as const,
    description: "",
    usage: "",
    execute: async () => {},
  };
  return { ctx: createCommandContext(msg, cmd, ""), replies };
}

describe("alarm helpers and Redis snowflake compatibility", () => {
  test("parses valid and rejects invalid durations", () => {
    expect(parseAlarmDuration("3m")).toBe(180);
    expect(parseAlarmDuration("3h6m")).toBe(3 * 3600 + 6 * 60);
    expect(parseAlarmDuration("1d2h3m4s")).toBe(86400 + 7200 + 180 + 4);

    for (const invalid of ["", "0s", "31d", "5w", "abc", "3m extra"]) {
      expect(() => parseAlarmDuration(invalid)).toThrow();
    }
  });

  test("formats alarm list targets identically to Python", () => {
    expect(
      formatAlarmListTarget("ignored", "https://discord.com/channels/1/2/3"),
    ).toBe("[nội dung](https://discord.com/channels/1/2/3)");
    expect(formatAlarmListTarget("line1\n`code`")).toBe("line1 'code'");
    const formatted = formatAlarmListTarget("a".repeat(150));
    expect(formatted.length).toBe(120);
    expect(formatted.endsWith("...")).toBe(true);
  });

  test("preserves exact 19-digit numeric snowflakes from Python Redis payloads", () => {
    const rawFromPython =
      '{"due_at": 1700000000.5, "channel_id": 1435001187505275033, "author_id": 466503036316155915, "message": "test \\"channel_id\\": 123", "message_link": null}';

    const record = parseAlarmRecord("py1", rawFromPython);
    expect(record.channelId).toBe("1435001187505275033");
    expect(record.authorId).toBe("466503036316155915");
    expect(record.dueAt).toBe(1700000000.5);
    expect(record.message).toBe('test "channel_id": 123');
    expect(record.messageLink).toBeNull();
  });
});

describe("AlarmManager", () => {
  test("retries load on ready after Redis failure", async () => {
    const record: AlarmRecord = {
      alarmId: "a1",
      dueAt: Date.now() / 1000 + 60,
      channelId: "10",
      authorId: "20",
      message: "uong nuoc",
      messageLink: null,
    };
    const { fakeRedis, manager } = makeAlarmTestContext({
      a1: serializeAlarmRecord(record),
    });
    fakeRedis.failHgetall = true;

    await manager.onReady();
    expect(manager.alarmsLoaded).toBe(false);
    expect(manager.alarmTasks.size).toBe(0);

    fakeRedis.failHgetall = false;
    await manager.onReady();
    expect(manager.alarmsLoaded).toBe(true);
    expect(manager.alarmTasks.has("a1")).toBe(true);
    await manager.unload();
  });

  test("chunks 30-day timer without 32-bit setTimeout overflow", async () => {
    const clock = new FakeTimerClock(1_700_000_000_000);
    const { cache, fakeRedis, manager } = makeAlarmTestContext({}, clock);

    const sent: unknown[] = [];
    cache.set("10", {
      send: async (payload: unknown) => {
        sent.push(payload);
      },
    });

    const thirtyDaysSec = 30 * 24 * 60 * 60;
    const record: AlarmRecord = {
      alarmId: "long1",
      dueAt: clock.now() / 1000 + thirtyDaysSec,
      channelId: "10",
      authorId: "20",
      message: "30 days later",
      messageLink: null,
    };
    fakeRedis.data.set("long1", serializeAlarmRecord(record));
    manager.scheduleAlarm(record);

    expect(clock.scheduledDelays).toEqual([MAX_TIMEOUT_MS]);

    // Advance 25 days (past 2^31-1 ms): must NOT fire yet!
    await clock.advanceBy(25 * 24 * 60 * 60 * 1000);
    expect(sent.length).toBe(0);
    expect(fakeRedis.data.has("long1")).toBe(true);

    // Advance remaining 5 days: must fire now!
    await clock.advanceBy(5 * 24 * 60 * 60 * 1000);
    expect(sent.length).toBe(1);
    expect(fakeRedis.data.has("long1")).toBe(false);
    await manager.unload();
  });

  test("restricts allowedMentions to author and deletes on success", async () => {
    const { cache, fakeRedis, manager } = makeAlarmTestContext();
    const record: AlarmRecord = {
      alarmId: "a1",
      dueAt: Date.now() / 1000 - 1,
      channelId: "10",
      authorId: "20",
      message: "@everyone ping",
      messageLink: null,
    };
    fakeRedis.data.set("a1", serializeAlarmRecord(record));

    const sent: unknown[] = [];
    cache.set("10", {
      send: async (payload: unknown) => {
        sent.push(payload);
      },
    });

    await manager.sendAlarm(record);

    expect(sent).toEqual([
      {
        content: "<@20> nhắc nè: @everyone ping",
        allowedMentions: { parse: [], users: ["20"] },
      },
    ]);
    expect(fakeRedis.data.has("a1")).toBe(false);
  });

  test("deletes alarm on permanent 404 NotFound", async () => {
    const { fakeRedis, manager } = makeAlarmTestContext();
    const record: AlarmRecord = {
      alarmId: "a2",
      dueAt: Date.now() / 1000 - 1,
      channelId: "10",
      authorId: "20",
      message: "missing channel",
      messageLink: null,
    };
    fakeRedis.data.set("a2", serializeAlarmRecord(record));

    await manager.sendAlarm(record);
    expect(fakeRedis.data.has("a2")).toBe(false);
  });

  test("retries 4 times and preserves record in Redis on persistent 503", async () => {
    const clock = new FakeTimerClock();
    const { cache, fakeRedis, manager } = makeAlarmTestContext({}, clock);
    const record: AlarmRecord = {
      alarmId: "a3",
      dueAt: clock.now() / 1000 - 1,
      channelId: "10",
      authorId: "20",
      message: "transient fail",
      messageLink: null,
    };
    fakeRedis.data.set("a3", serializeAlarmRecord(record));

    let attempts = 0;
    cache.set("10", {
      send: async () => {
        attempts += 1;
        throw Object.assign(new Error("server error"), { status: 503 });
      },
    });

    const sendPromise = manager.sendAlarm(record);
    await Promise.resolve();
    await clock.advanceBy(5_000);
    await clock.advanceBy(15_000);
    await clock.advanceBy(30_000);
    await sendPromise;

    expect(attempts).toBe(4);
    expect(fakeRedis.data.has("a3")).toBe(true);
  });

  test("unsetAlarm checks owner and cleans corrupt payloads", async () => {
    const record: AlarmRecord = {
      alarmId: "own1",
      dueAt: Date.now() / 1000 + 60,
      channelId: "10",
      authorId: "100",
      message: "mine",
      messageLink: null,
    };
    const { fakeRedis, manager } = makeAlarmTestContext({
      own1: serializeAlarmRecord(record),
      bad1: "{not-json",
    });

    const other = makeFakeCmdCtx("200");
    await manager.unsetAlarm(other.ctx, "own1");
    expect(other.replies[0]).toEqual({
      content: "Bạn chỉ có thể huỷ alarm của chính bạn.",
      allowedMentions: { repliedUser: false },
    });
    expect(fakeRedis.data.has("own1")).toBe(true);

    const owner = makeFakeCmdCtx("100");
    const controller = manager.scheduleAlarm(record);
    await manager.unsetAlarm(owner.ctx, "own1");
    expect(owner.replies[0]).toEqual({
      content: "Đã huỷ alarm `own1`.",
      allowedMentions: { repliedUser: false },
    });
    expect(fakeRedis.data.has("own1")).toBe(false);
    expect(controller.signal.aborted).toBe(true);

    await manager.unsetAlarm(owner.ctx, "bad1");
    expect(fakeRedis.data.has("bad1")).toBe(false);
    await manager.unload();
  });

  test("unload cancels all pending alarm timers", async () => {
    const record: AlarmRecord = {
      alarmId: "p1",
      dueAt: Date.now() / 1000 + 60,
      channelId: "10",
      authorId: "20",
      message: "pending",
      messageLink: null,
    };
    const { manager } = makeAlarmTestContext();
    const controller = manager.scheduleAlarm(record);

    await manager.unload();
    expect(controller.signal.aborted).toBe(true);
    expect(manager.alarmTasks.size).toBe(0);
  });
});
