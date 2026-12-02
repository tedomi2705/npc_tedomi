import type { DiscordGatewayAdapterCreator } from "@discordjs/voice";
import { ActivityType, ChannelType } from "discord.js";
import { createLogger, type Logger } from "../../logger.ts";
import { AsyncLock } from "../../utils/lock.ts";
import {
  AbortError,
  defaultClock,
  delay,
  type TimerClock,
} from "../../utils/timer.ts";
import {
  discordVoiceTransport,
  type VoiceConnectionLike,
  VoiceConnectionStatus,
  type VoiceTransport,
} from "./adapter.ts";
import { VoiceChannelStore } from "./store.ts";

const PERMANENT_DISCORD_ERROR_CODES = new Set([10003, 50001, 50013]);

export const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_RECOVERY_TIMEOUT_MS = 5_000;

export interface VoiceGuildLike {
  id: string;
  available?: boolean;
  voiceAdapterCreator: DiscordGatewayAdapterCreator;
  channels: {
    cache: {
      get(id: string): unknown;
    };
  };
}

export interface VoiceTargetChannelLike {
  id: string;
  name: string;
  type: ChannelType.GuildVoice | ChannelType.GuildStageVoice;
  guild: VoiceGuildLike;
}

export interface VoiceStateLike {
  id: string;
  channelId: string | null;
  guild: { id: string };
}

export interface VoiceBotClient {
  user: {
    id: string;
    setActivity(name: string, options?: { type?: ActivityType }): unknown;
  } | null;
  guilds: {
    cache: {
      get(id: string): VoiceGuildLike | undefined;
    };
  };
  channels: {
    cache: {
      get(id: string): unknown;
    };
    fetch(id: string): Promise<unknown>;
  };
  isReady(): boolean;
}

export function isVoiceTargetChannel(
  channel: unknown,
): channel is VoiceTargetChannelLike {
  if (typeof channel !== "object" || channel === null) {
    return false;
  }
  const ch = channel as { type?: unknown; id?: unknown; guild?: unknown };
  return (
    (ch.type === ChannelType.GuildVoice ||
      ch.type === ChannelType.GuildStageVoice) &&
    typeof ch.id === "string" &&
    typeof ch.guild === "object" &&
    ch.guild !== null
  );
}

function isPermanentDiscordError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const err = error as { status?: unknown; code?: unknown };
  if (err.status === 404 || err.status === 403) {
    return true;
  }
  if (
    typeof err.code === "number" &&
    PERMANENT_DISCORD_ERROR_CODES.has(err.code)
  ) {
    return true;
  }
  return false;
}

export interface VoiceManagerOptions {
  store?: VoiceChannelStore;
  transport?: VoiceTransport;
  clock?: TimerClock;
  logger?: Logger;
  reconnectGraceSeconds?: number;
  reconcileSeconds?: number;
  connectTimeoutMs?: number;
  recoveryTimeoutMs?: number;
  isClosed?: () => boolean;
}

export class VoiceManager {
  readonly voiceChannels = new Map<string, string>();
  readonly leavingGuilds = new Set<string>();
  readonly reconnectTasks = new Map<string, AbortController>();

  private readonly client: VoiceBotClient;
  readonly store: VoiceChannelStore;
  private readonly transport: VoiceTransport;
  private readonly clock: TimerClock;
  private readonly logger: Logger;
  private readonly reconnectGraceSeconds: number;
  private readonly reconcileSeconds: number;
  private readonly connectTimeoutMs: number;
  private readonly recoveryTimeoutMs: number;
  private readonly isClosedFn: () => boolean;

  private readonly locks = new Map<string, AsyncLock>();
  private readonly attachedConnections = new WeakSet<VoiceConnectionLike>();
  private reconcileAbort: AbortController | null = null;
  private unloaded = false;

  constructor(client: VoiceBotClient, options: VoiceManagerOptions = {}) {
    this.client = client;
    this.store = options.store ?? new VoiceChannelStore();
    this.transport = options.transport ?? discordVoiceTransport;
    this.clock = options.clock ?? defaultClock;
    this.logger = options.logger ?? createLogger("npc.voice");
    this.reconnectGraceSeconds =
      options.reconnectGraceSeconds ??
      Number.parseInt(process.env.VOICE_RECONNECT_GRACE_SECONDS ?? "15", 10);
    this.reconcileSeconds =
      options.reconcileSeconds ??
      Number.parseInt(process.env.VOICE_RECONCILE_SECONDS ?? "120", 10);
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.recoveryTimeoutMs =
      options.recoveryTimeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS;
    this.isClosedFn = options.isClosed ?? (() => this.unloaded);
  }

  private isClosed(): boolean {
    return this.unloaded || this.isClosedFn();
  }

  getLock(guildId: string): AsyncLock {
    let lock = this.locks.get(guildId);
    if (!lock) {
      lock = new AsyncLock();
      this.locks.set(guildId, lock);
    }
    return lock;
  }

  async initialize(): Promise<void> {
    await this.store.ping();
    const loaded = await this.store.loadAll();
    this.voiceChannels.clear();
    for (const [guildId, channelId] of loaded.entries()) {
      this.voiceChannels.set(guildId, channelId);
    }
  }

  async onReady(): Promise<void> {
    await this.updatePresence();
    this.ensureReconcileLoop();
  }

  async unload(): Promise<void> {
    this.unloaded = true;
    this.stopReconcileLoop();

    for (const controller of this.reconnectTasks.values()) {
      controller.abort();
    }
    this.reconnectTasks.clear();

    for (const conn of this.transport.getVoiceConnections().values()) {
      try {
        if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
          conn.destroy();
        }
      } catch (error) {
        this.logger.error(
          "Error destroying voice connection during unload",
          error,
        );
      }
    }

    await this.store.close();
  }

  cancelReconnect(guildId: string): void {
    const controller = this.reconnectTasks.get(guildId);
    if (controller) {
      this.reconnectTasks.delete(guildId);
      controller.abort();
    }
  }

  scheduleReconnect(guildId: string, channelId: string): void {
    if (this.leavingGuilds.has(guildId) || this.isClosed()) {
      return;
    }
    if (this.reconnectTasks.has(guildId)) {
      return;
    }

    const controller = new AbortController();
    this.reconnectTasks.set(guildId, controller);

    void (async () => {
      try {
        await delay(
          this.reconnectGraceSeconds * 1000,
          controller.signal,
          this.clock,
        );
        if (
          this.isClosed() ||
          this.leavingGuilds.has(guildId) ||
          this.voiceChannels.get(guildId) !== channelId
        ) {
          return;
        }

        const conn = this.transport.getVoiceConnection(guildId);
        if (conn && conn.state.status === VoiceConnectionStatus.Ready) {
          return;
        }

        this.logger.info(
          `Voice connection for guild ${guildId} did not recover after ${this.reconnectGraceSeconds}s; forcing fresh reconnect.`,
        );
        await this.connectChannel(channelId, { restartStale: true });
      } catch (error) {
        if (!(error instanceof AbortError)) {
          this.logger.error(
            `Delayed voice reconnect failed for guild ${guildId}`,
            error,
          );
        }
      } finally {
        if (this.reconnectTasks.get(guildId) === controller) {
          this.reconnectTasks.delete(guildId);
        }
      }
    })();
  }

  private ensureReconcileLoop(): void {
    if (
      this.voiceChannels.size === 0 ||
      this.reconcileAbort !== null ||
      this.isClosed()
    ) {
      return;
    }
    const controller = new AbortController();
    this.reconcileAbort = controller;
    void this.runReconcileLoop(controller.signal);
  }

  private stopReconcileLoop(): void {
    if (this.reconcileAbort) {
      this.reconcileAbort.abort();
      this.reconcileAbort = null;
    }
  }

  private async runReconcileLoop(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.isClosed()) {
      if (this.voiceChannels.size === 0 || !this.client.isReady()) {
        try {
          await delay(5_000, signal, this.clock);
        } catch (error) {
          if (error instanceof AbortError) return;
        }
        continue;
      }

      try {
        await this.reconcileOnce();
        await delay(this.reconcileSeconds * 1000, signal, this.clock);
      } catch (error) {
        if (error instanceof AbortError) {
          return;
        }
        this.logger.error("Voice reconcile loop error", error);
        try {
          await delay(5_000, signal, this.clock);
        } catch (delayErr) {
          if (delayErr instanceof AbortError) return;
        }
      }
    }
  }

  async reconcileOnce(): Promise<void> {
    let removedAny = false;

    for (const [guildId, channelId] of Array.from(
      this.voiceChannels.entries(),
    )) {
      if (this.leavingGuilds.has(guildId)) {
        continue;
      }

      const { channel, permanentlyMissing } = await this.resolveVoiceChannel(
        guildId,
        channelId,
      );
      if (!channel) {
        if (permanentlyMissing) {
          this.logger.warn(
            `Voice channel ${channelId} no longer exists or is inaccessible; removing saved entry for guild ${guildId}`,
          );
          this.voiceChannels.delete(guildId);
          await this.store.deleteChannel(guildId);
          removedAny = true;
        }
        continue;
      }

      const conn = this.transport.getVoiceConnection(guildId);
      if (!conn || conn.state.status !== VoiceConnectionStatus.Ready) {
        try {
          await this.connectChannel(channel);
        } catch (error) {
          this.logger.error(
            `Failed reconciling voice connection for guild ${guildId} (channel ${channelId})`,
            error,
          );
        }
      }
    }

    if (removedAny) {
      await this.updatePresence();
    }
  }

  async resolveVoiceChannel(
    guildId: string,
    channelId: string,
  ): Promise<{
    channel: VoiceTargetChannelLike | null;
    permanentlyMissing: boolean;
  }> {
    const guild = this.client.guilds.cache.get(guildId);
    if (!guild || guild.available === false) {
      return { channel: null, permanentlyMissing: false };
    }

    const cached = guild.channels.cache.get(channelId);
    if (isVoiceTargetChannel(cached)) {
      return { channel: cached, permanentlyMissing: false };
    }
    if (cached !== undefined && cached !== null) {
      return { channel: null, permanentlyMissing: true };
    }

    let fetched: unknown;
    try {
      fetched = await this.client.channels.fetch(channelId);
    } catch (error) {
      if (isPermanentDiscordError(error)) {
        return { channel: null, permanentlyMissing: true };
      }
      this.logger.warn(
        `Transient error resolving voice channel ${channelId} in guild ${guildId}:`,
        error,
      );
      return { channel: null, permanentlyMissing: false };
    }

    if (isVoiceTargetChannel(fetched)) {
      return { channel: fetched, permanentlyMissing: false };
    }
    return { channel: null, permanentlyMissing: true };
  }

  private attachConnectionListeners(
    guildId: string,
    conn: VoiceConnectionLike,
  ): void {
    if (this.attachedConnections.has(conn)) {
      return;
    }
    this.attachedConnections.add(conn);

    conn.on("error", (error: unknown) => {
      this.logger.warn(`Voice connection error in guild ${guildId}:`, error);
    });

    conn.on(VoiceConnectionStatus.Disconnected, () => {
      void this.handleConnectionDisconnected(guildId, conn);
    });
  }

  async handleConnectionDisconnected(
    guildId: string,
    conn: VoiceConnectionLike,
  ): Promise<void> {
    if (this.leavingGuilds.has(guildId) || this.isClosed()) {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
        try {
          conn.destroy();
        } catch {
          // ignore
        }
      }
      return;
    }

    const signallingPromise = this.transport
      .entersState(
        conn,
        VoiceConnectionStatus.Signalling,
        this.recoveryTimeoutMs,
      )
      .then(() => true);
    const connectingPromise = this.transport
      .entersState(
        conn,
        VoiceConnectionStatus.Connecting,
        this.recoveryTimeoutMs,
      )
      .then(() => true);

    // Prevent unhandled rejection from the losing branch of Promise.race.
    signallingPromise.catch(() => {});
    connectingPromise.catch(() => {});

    try {
      await Promise.race([signallingPromise, connectingPromise]);
      this.logger.info(
        `Voice connection in guild ${guildId} is recovering in-place.`,
      );
    } catch {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
        try {
          conn.destroy();
        } catch {
          // ignore
        }
      }
      const targetChannelId = this.voiceChannels.get(guildId);
      if (
        targetChannelId &&
        !this.leavingGuilds.has(guildId) &&
        !this.isClosed()
      ) {
        this.logger.info(
          `Voice connection disconnected in guild ${guildId}; scheduling fallback reconnect in ${this.reconnectGraceSeconds}s.`,
        );
        this.scheduleReconnect(guildId, targetChannelId);
      }
    }
  }

  private async connectChannelLocked(
    channel: VoiceTargetChannelLike,
    restartStale = false,
  ): Promise<VoiceConnectionLike> {
    const guildId = channel.guild.id;
    const existing = this.transport.getVoiceConnection(guildId);

    if (existing) {
      if (existing.state.status === VoiceConnectionStatus.Ready) {
        if (existing.joinConfig.channelId === channel.id) {
          this.cancelReconnect(guildId);
          return existing;
        }
        this.logger.info(
          `Moving voice connection in guild ${guildId} to channel ${channel.id}`,
        );
        const moved = this.transport.joinVoiceChannel({
          channelId: channel.id,
          guildId,
          adapterCreator: channel.guild.voiceAdapterCreator,
          selfDeaf: false,
          selfMute: false,
        });
        this.attachConnectionListeners(guildId, moved);
        await this.transport.entersState(
          moved,
          VoiceConnectionStatus.Ready,
          this.connectTimeoutMs,
        );
        this.cancelReconnect(guildId);
        return moved;
      }

      if (
        !restartStale &&
        (existing.state.status === VoiceConnectionStatus.Connecting ||
          existing.state.status === VoiceConnectionStatus.Signalling)
      ) {
        this.logger.info(
          `Voice connection for guild ${guildId} is recovering in-place; waiting before forcing a new handshake.`,
        );
        this.scheduleReconnect(guildId, channel.id);
        return existing;
      }

      if (existing.state.status !== VoiceConnectionStatus.Destroyed) {
        try {
          existing.destroy();
        } catch (error) {
          this.logger.error(
            `Error destroying stale voice connection for guild ${guildId}`,
            error,
          );
        }
      }
    }

    this.logger.info(
      `Connecting to voice channel: ${channel.name} (${channel.id})`,
    );
    const conn = this.transport.joinVoiceChannel({
      channelId: channel.id,
      guildId,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });
    this.attachConnectionListeners(guildId, conn);

    try {
      await this.transport.entersState(
        conn,
        VoiceConnectionStatus.Ready,
        this.connectTimeoutMs,
      );
    } catch (error) {
      if (conn.state.status !== VoiceConnectionStatus.Destroyed) {
        try {
          conn.destroy();
        } catch {
          // ignore
        }
      }
      throw error;
    }

    this.cancelReconnect(guildId);
    return conn;
  }

  async connectChannel(
    channelOrId: string | VoiceTargetChannelLike,
    options: { restartStale?: boolean } = {},
  ): Promise<VoiceConnectionLike | null> {
    let channel: VoiceTargetChannelLike;
    if (typeof channelOrId === "string") {
      const resolved = this.client.channels.cache.get(channelOrId);
      if (!isVoiceTargetChannel(resolved)) {
        this.logger.warn(`Invalid voice channel ${channelOrId}`);
        return null;
      }
      channel = resolved;
    } else {
      channel = channelOrId;
    }

    return this.getLock(channel.guild.id).runExclusive(() =>
      this.connectChannelLocked(channel, options.restartStale ?? false),
    );
  }

  async joinChannel(
    guildId: string,
    channel: VoiceTargetChannelLike,
  ): Promise<VoiceConnectionLike> {
    const conn = await this.getLock(guildId).runExclusive(async () => {
      const connected = await this.connectChannelLocked(channel);
      this.voiceChannels.set(guildId, channel.id);
      await this.store.setChannel(guildId, channel.id);
      this.cancelReconnect(guildId);
      return connected;
    });

    this.ensureReconcileLoop();
    await this.updatePresence();
    return conn;
  }

  async leaveGuild(guildId: string): Promise<boolean> {
    const left = await this.getLock(guildId).runExclusive(async () => {
      const rawConn = this.transport.getVoiceConnection(guildId);
      const conn =
        rawConn && rawConn.state.status !== VoiceConnectionStatus.Destroyed
          ? rawConn
          : undefined;
      const wasTracked = this.voiceChannels.has(guildId);
      if (!wasTracked && !conn) {
        return false;
      }

      this.leavingGuilds.add(guildId);
      try {
        this.cancelReconnect(guildId);
        this.voiceChannels.delete(guildId);
        if (wasTracked) {
          await this.store.deleteChannel(guildId);
        }
        if (conn) {
          conn.destroy();
        }
      } finally {
        this.leavingGuilds.delete(guildId);
      }
      return true;
    });

    if (!left) {
      return false;
    }

    if (this.voiceChannels.size === 0) {
      this.stopReconcileLoop();
    }

    await this.updatePresence();
    return true;
  }

  async updatePresence(): Promise<void> {
    if (this.isClosed() || !this.client.isReady() || !this.client.user) {
      return;
    }
    const activityName = `Đang ảo discord tại ${this.voiceChannels.size} room(s)`;
    this.client.user.setActivity(activityName, {
      type: ActivityType.Listening,
    });
  }

  onVoiceStateUpdate(
    _oldState: VoiceStateLike,
    newState: VoiceStateLike,
  ): void {
    const botUserId = this.client.user?.id;
    if (!botUserId || newState.id !== botUserId) {
      return;
    }

    const guildId = newState.guild.id;
    if (newState.channelId === null) {
      if (this.leavingGuilds.has(guildId) || !this.voiceChannels.has(guildId)) {
        this.logger.info(
          `Bot intentionally left voice in guild ${guildId}, no reconnect.`,
        );
        return;
      }
      const channelId = this.voiceChannels.get(guildId);
      if (channelId) {
        this.logger.info(
          `Bot disconnected from voice in guild ${guildId}; scheduling fallback reconnect check in ${this.reconnectGraceSeconds}s.`,
        );
        this.cancelReconnect(guildId);
        this.scheduleReconnect(guildId, channelId);
      }
    } else {
      this.cancelReconnect(guildId);
    }
  }
}
