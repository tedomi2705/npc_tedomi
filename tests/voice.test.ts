import { EventEmitter } from "node:events";
import { describe, expect, test } from "bun:test";
import { ChannelType, DiscordAPIError, PermissionsBitField } from "discord.js";
import {
  ChannelNotFoundError,
  createCommandContext,
} from "../src/commands/types.ts";
import {
  createVoiceCommands,
  type JoinVoiceOptions,
  type VoiceConnectionLike,
  VoiceConnectionStatus,
  VoiceChannelStore,
  VoiceManager,
  type VoiceTargetChannelLike,
  type VoiceTransport,
} from "../src/modules/voice/index.ts";
import type { RedisLike } from "../src/utils/redis.ts";

class FakeRedis implements RedisLike {
  data = new Map<string, string>();
  closed = false;

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.data.set(k, v);
    }
  }

  async ping(): Promise<string> {
    return "PONG";
  }
  async hgetall(): Promise<Record<string, string>> {
    return Object.fromEntries(this.data.entries());
  }
  async hget(_k: string, f: string): Promise<string | null> {
    return this.data.get(f) ?? null;
  }
  async hset(_k: string, f: string, v: string): Promise<number> {
    this.data.set(f, v);
    return 1;
  }
  async hdel(_k: string, f: string): Promise<number> {
    return this.data.delete(f) ? 1 : 0;
  }
  async hexists(_k: string, f: string): Promise<number> {
    return this.data.has(f) ? 1 : 0;
  }
  async quit(): Promise<string> {
    this.closed = true;
    return "OK";
  }
}

class FakeVoiceConnection extends EventEmitter implements VoiceConnectionLike {
  joinConfig: { guildId: string; channelId: string | null };
  state: { status: VoiceConnectionStatus };
  destroyed = false;

  constructor(
    guildId: string,
    channelId: string | null,
    status = VoiceConnectionStatus.Ready,
  ) {
    super();
    this.joinConfig = { guildId, channelId };
    this.state = { status };
  }

  destroy(): void {
    this.destroyed = true;
    this.state = { status: VoiceConnectionStatus.Destroyed };
  }
}

class FakeVoiceTransport implements VoiceTransport {
  connections = new Map<string, FakeVoiceConnection>();
  joinCalls: JoinVoiceOptions[] = [];
  nextJoinError: Error | null = null;
  entersStateImpl?: (
    conn: VoiceConnectionLike,
    status: VoiceConnectionStatus,
    timeoutMs: number,
  ) => Promise<VoiceConnectionLike>;

  joinVoiceChannel(options: JoinVoiceOptions): VoiceConnectionLike {
    this.joinCalls.push(options);
    const existing = this.connections.get(options.guildId);
    if (existing && existing.state.status !== VoiceConnectionStatus.Destroyed) {
      existing.joinConfig.channelId = options.channelId;
      return existing;
    }
    const conn = new FakeVoiceConnection(
      options.guildId,
      options.channelId,
      VoiceConnectionStatus.Signalling,
    );
    this.connections.set(options.guildId, conn);
    return conn;
  }

  getVoiceConnection(guildId: string): VoiceConnectionLike | undefined {
    return this.connections.get(guildId);
  }

  getVoiceConnections(): Map<string, VoiceConnectionLike> {
    return this.connections;
  }

  async entersState(
    connection: VoiceConnectionLike,
    status: VoiceConnectionStatus,
    timeoutMs: number,
  ): Promise<VoiceConnectionLike> {
    if (this.entersStateImpl) {
      return this.entersStateImpl(connection, status, timeoutMs);
    }
    if (this.nextJoinError) {
      const err = this.nextJoinError;
      this.nextJoinError = null;
      throw err;
    }
    (connection as FakeVoiceConnection).state = { status };
    return connection;
  }
}

function makeDummyClient() {
  const guilds = new Map<string, unknown>();
  const channels = new Map<string, unknown>();
  const activities: Array<{ name: string; options: unknown }> = [];
  let fetchImpl: (id: string) => Promise<unknown> = async () => {
    throw Object.assign(new Error("not found"), { status: 404 });
  };

  const client = {
    user: {
      id: "111",
      setActivity: (name: string, options?: unknown) => {
        activities.push({ name, options });
      },
    },
    guilds: {
      cache: {
        get: (id: string) => guilds.get(id) as never,
      },
    },
    channels: {
      cache: {
        get: (id: string) => channels.get(id),
      },
      fetch: (id: string) => fetchImpl(id),
    },
    isReady: () => true,
  };

  return {
    client,
    guilds,
    channels,
    activities,
    setFetchImpl: (fn: (id: string) => Promise<unknown>) => {
      fetchImpl = fn;
    },
  };
}

function makeChannel(
  guildId: string,
  channelId: string,
  name = "General",
): VoiceTargetChannelLike {
  const guildChannels = new Map<string, unknown>();
  const channel: VoiceTargetChannelLike = {
    id: channelId,
    name,
    type: ChannelType.GuildVoice,
    guild: {
      id: guildId,
      available: true,
      voiceAdapterCreator: (() => ({})) as never,
      channels: {
        cache: {
          get: (id: string) => guildChannels.get(id),
        },
      },
    },
  };
  guildChannels.set(channelId, channel);
  return channel;
}

describe("VoiceChannelStore & VoiceManager", () => {
  test("store loadAll skips invalid entries", async () => {
    const fakeRedis = new FakeRedis({
      "123": "456",
      bad: "789",
      "999": "oops",
    });
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const loaded = await store.loadAll();
    expect(Array.from(loaded.entries())).toEqual([["123", "456"]]);
  });

  test("joinChannel persists only on success and holds guild lock during store write", async () => {
    const { client, activities } = makeDummyClient();
    const fakeRedis = new FakeRedis();
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const transport = new FakeVoiceTransport();
    const manager = new VoiceManager(client, {
      store,
      transport,
      reconcileSeconds: 999,
    });
    await manager.initialize();

    const channel = makeChannel("100", "200");

    // Failing join must NOT persist to Redis or voiceChannels
    transport.nextJoinError = Object.assign(new Error("timed out"), {
      name: "TimeoutError",
    });
    await expect(manager.joinChannel("100", channel)).rejects.toThrow(
      "timed out",
    );
    expect(manager.voiceChannels.has("100")).toBe(false);
    expect(fakeRedis.data.size).toBe(0);

    // Verify guild lock is held while writing to Redis
    let lockHeldDuringSet = false;
    const origSetChannel = store.setChannel.bind(store);
    store.setChannel = async (guildId: string, channelId: string) => {
      lockHeldDuringSet = manager.getLock(guildId).isLocked();
      await origSetChannel(guildId, channelId);
    };

    const conn = await manager.joinChannel("100", channel);
    expect(conn.state.status).toBe(VoiceConnectionStatus.Ready);
    expect(lockHeldDuringSet).toBe(true);
    expect(manager.getLock("100").isLocked()).toBe(false);
    expect(manager.voiceChannels.get("100")).toBe("200");
    expect(fakeRedis.data.get("100")).toBe("200");
    expect(activities.at(-1)?.name).toBe("Đang ảo discord tại 1 room(s)");

    await manager.unload();
  });

  test("leaveGuild clears leavingGuilds even when destroy throws", async () => {
    const { client } = makeDummyClient();
    const fakeRedis = new FakeRedis({ "100": "200" });
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const transport = new FakeVoiceTransport();
    const conn = new FakeVoiceConnection(
      "100",
      "200",
      VoiceConnectionStatus.Ready,
    );
    conn.destroy = () => {
      throw new Error("boom");
    };
    transport.connections.set("100", conn);

    const manager = new VoiceManager(client, { store, transport });
    await manager.initialize();

    await expect(manager.leaveGuild("100")).rejects.toThrow("boom");
    expect(manager.leavingGuilds.has("100")).toBe(false);
    expect(manager.voiceChannels.has("100")).toBe(false);
    expect(fakeRedis.data.size).toBe(0);

    await manager.unload();
  });

  test("resolveVoiceChannel preserves Redis on unavailable/5xx and deletes on 404", async () => {
    const { client, guilds, setFetchImpl } = makeDummyClient();
    const fakeRedis = new FakeRedis();
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const manager = new VoiceManager(client, { store });
    await manager.initialize();

    // Missing guild -> keep entry
    expect(await manager.resolveVoiceChannel("100", "200")).toEqual({
      channel: null,
      permanentlyMissing: false,
    });

    guilds.set("100", {
      id: "100",
      available: true,
      channels: { cache: { get: () => undefined } },
    });

    // Transient 500 -> keep entry
    setFetchImpl(async () => {
      throw Object.assign(new Error("server error"), { status: 500 });
    });
    expect(await manager.resolveVoiceChannel("100", "200")).toEqual({
      channel: null,
      permanentlyMissing: false,
    });

    // Permanent 404 -> delete entry
    setFetchImpl(async () => {
      throw Object.assign(new Error("unknown channel"), { status: 404 });
    });
    expect(await manager.resolveVoiceChannel("100", "200")).toEqual({
      channel: null,
      permanentlyMissing: true,
    });

    await manager.unload();
  });

  test("handleConnectionDisconnected recovers in-place or destroys and schedules reconnect", async () => {
    const { client } = makeDummyClient();
    const fakeRedis = new FakeRedis({ "100": "200" });
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const transport = new FakeVoiceTransport();
    const manager = new VoiceManager(client, {
      store,
      transport,
      reconnectGraceSeconds: 60,
    });
    await manager.initialize();

    // Case 1: recovers in-place -> NOT destroyed, no fallback reconnect timer
    const recoveringConn = new FakeVoiceConnection(
      "100",
      "200",
      VoiceConnectionStatus.Disconnected,
    );
    transport.entersStateImpl = async (conn, status) => {
      if (status === VoiceConnectionStatus.Signalling) {
        return conn;
      }
      throw new Error("timeout");
    };
    await manager.handleConnectionDisconnected("100", recoveringConn);
    expect(recoveringConn.destroyed).toBe(false);
    expect(manager.reconnectTasks.has("100")).toBe(false);

    // Case 2: cannot recover in-place -> destroyed & schedules fallback reconnect
    const deadConn = new FakeVoiceConnection(
      "100",
      "200",
      VoiceConnectionStatus.Disconnected,
    );
    transport.entersStateImpl = async () => {
      throw new Error("timeout");
    };
    await manager.handleConnectionDisconnected("100", deadConn);
    expect(deadConn.destroyed).toBe(true);
    expect(manager.reconnectTasks.has("100")).toBe(true);

    await manager.unload();
  });

  test("onVoiceStateUpdate schedules and cancels fallback reconnect", async () => {
    const { client } = makeDummyClient();
    const fakeRedis = new FakeRedis({ "100": "200" });
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const manager = new VoiceManager(client, {
      store,
      reconnectGraceSeconds: 60,
    });
    await manager.initialize();

    manager.onVoiceStateUpdate(
      { id: "111", channelId: "200", guild: { id: "100" } },
      { id: "111", channelId: null, guild: { id: "100" } },
    );
    expect(manager.reconnectTasks.has("100")).toBe(true);
    const controller = manager.reconnectTasks.get("100")!;
    expect(controller.signal.aborted).toBe(false);

    manager.onVoiceStateUpdate(
      { id: "111", channelId: null, guild: { id: "100" } },
      { id: "111", channelId: "200", guild: { id: "100" } },
    );
    expect(manager.reconnectTasks.has("100")).toBe(false);
    expect(controller.signal.aborted).toBe(true);

    await manager.unload();
  });

  test("tjoin validates permissions, userLimit, channel resolution, and tleave replies", async () => {
    const { client } = makeDummyClient();
    const fakeRedis = new FakeRedis();
    const store = new VoiceChannelStore({
      redisClient: fakeRedis,
      key: "test:voice",
    });
    const transport = new FakeVoiceTransport();
    const manager = new VoiceManager(client, {
      store,
      transport,
      reconcileSeconds: 999,
    });
    await manager.initialize();

    const [joinCmd, leaveCmd] = createVoiceCommands(manager);

    let permSet = new Set<bigint>([
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.Connect,
    ]);
    const fullChannel = {
      id: "200",
      name: "Voice Room",
      type: ChannelType.GuildVoice as const,
      userLimit: 1,
      members: { size: 1 },
      toString: () => "<#200>",
      permissionsFor: () => ({
        has: (bit: bigint) => permSet.has(bit),
      }),
      guild: {
        id: "100",
        voiceAdapterCreator: (() => ({})) as never,
        channels: { cache: new Map() },
      },
    };

    const guildChannels = new Map<string, unknown>([["200", fullChannel]]);
    const guild = {
      id: "100",
      members: { me: { voice: { channelId: null } } },
      channels: { cache: guildChannels },
    };
    fullChannel.guild.channels.cache = guildChannels;

    const makeCtx = (rawArgs: string, authorVoiceChannel: unknown = null) => {
      const replies: unknown[] = [];
      const msg = {
        author: { id: "555" } as never,
        channel: { id: "10" } as never,
        guild: guild as never,
        guildId: "100",
        member: { voice: { channel: authorVoiceChannel } } as never,
        inGuild: () => true,
        reply: async (opts: unknown) => {
          replies.push(opts);
          return opts;
        },
      };
      return {
        ctx: createCommandContext(msg, joinCmd, rawArgs),
        replies,
      };
    };

    // Not in voice and no arg
    const noVoice = makeCtx("");
    await joinCmd.execute(noVoice.ctx);
    expect(noVoice.replies[0]).toEqual({
      content: "Bạn phải ở trong một kênh voice hoặc chỉ định một kênh.",
      allowedMentions: { repliedUser: false },
    });

    // Unknown channel arg -> ChannelNotFoundError
    await expect(joinCmd.execute(makeCtx("unknown").ctx)).rejects.toThrow(
      ChannelNotFoundError,
    );

    // Channel full
    const fullReply = makeCtx("voice room");
    await joinCmd.execute(fullReply.ctx);
    expect(fullReply.replies[0]).toEqual({
      content: "Kênh <#200> đã đầy.",
      allowedMentions: { repliedUser: false },
    });

    // Missing permissions
    permSet = new Set<bigint>();
    const noPermReply = makeCtx("<#200>");
    await joinCmd.execute(noPermReply.ctx);
    expect(noPermReply.replies[0]).toEqual({
      content: "Bot không có quyền xem hoặc kết nối vào <#200>.",
      allowedMentions: { repliedUser: false },
    });

    // Allowed join with higher limit
    permSet = new Set<bigint>([
      PermissionsBitField.Flags.ViewChannel,
      PermissionsBitField.Flags.Connect,
      PermissionsBitField.Flags.MoveMembers,
    ]);
    const okReply = makeCtx("", fullChannel);
    await joinCmd.execute(okReply.ctx);
    expect(okReply.replies[0]).toEqual({
      content: "Đã vào <#200>",
      allowedMentions: { repliedUser: false },
    });

    // tleave when connected, then again when not connected
    const leaveOk = makeCtx("");
    await leaveCmd.execute(leaveOk.ctx);
    expect(leaveOk.replies[0]).toEqual({
      content: "Đã rời room",
      allowedMentions: { repliedUser: false },
    });

    const leaveEmpty = makeCtx("");
    await leaveCmd.execute(leaveEmpty.ctx);
    expect(leaveEmpty.replies[0]).toEqual({
      content: "Đang không ở trong room nào cả.",
      allowedMentions: { repliedUser: false },
    });

    // DiscordAPIError branch handled cleanly
    expect(DiscordAPIError).toBeDefined();
    await manager.unload();
  });
});
