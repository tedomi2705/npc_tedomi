import { Client, Events, GatewayIntentBits, Partials } from "discord.js";
import { createHelpCommand } from "./commands/help.ts";
import { CommandRouter } from "./commands/router.ts";
import { type BotConfig, loadConfig } from "./config.ts";
import { HealthServer, HealthWatchdog } from "./health.ts";
import { createLogger, type Logger } from "./logger.ts";
import {
  AlarmManager,
  AlarmStore,
  createAlarmCommand,
} from "./modules/alarm/index.ts";
import { createGeneralCommands } from "./modules/general/index.ts";
import {
  createVoiceCommands,
  VoiceChannelStore,
  VoiceManager,
} from "./modules/voice/index.ts";
import { createRedisClient, type RedisLike } from "./utils/redis.ts";

export class NPCBot {
  readonly config: BotConfig;
  readonly client: Client;
  readonly logger: Logger;

  redis: RedisLike | null = null;
  alarmManager: AlarmManager | null = null;
  voiceManager: VoiceManager | null = null;
  router: CommandRouter | null = null;
  healthServer: HealthServer | null = null;
  healthWatchdog: HealthWatchdog | null = null;

  private closed = false;
  private closingPromise: Promise<void> | null = null;

  constructor(
    config: BotConfig = loadConfig(),
    logger = createLogger("npc", config.logLevel),
  ) {
    this.config = config;
    this.logger = logger;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
      ],
      partials: [Partials.Channel],
    });
  }

  isClosed(): boolean {
    return this.closed;
  }

  isHealthy(): boolean {
    return this.client.isReady() && !this.closed;
  }

  async start(token: string): Promise<void> {
    const redisUrl = process.env.REDIS_URL;
    if (!redisUrl) {
      throw new Error("REDIS_URL environment variable is required");
    }

    const redis = createRedisClient(redisUrl);
    this.redis = redis;
    await redis.ping();

    const alarmStore = new AlarmStore({
      redisClient: redis,
      key: this.config.alarmsRedisKey,
    });
    const voiceStore = new VoiceChannelStore({
      redisClient: redis,
      key: this.config.voiceChannelsRedisKey,
    });

    const alarmManager = new AlarmManager(this.client, { store: alarmStore });
    const voiceManager = new VoiceManager(this.client, {
      store: voiceStore,
      reconnectGraceSeconds: this.config.voiceReconnectGraceSeconds,
      reconcileSeconds: this.config.voiceReconcileSeconds,
      isClosed: () => this.closed,
    });

    this.alarmManager = alarmManager;
    this.voiceManager = voiceManager;

    await voiceManager.initialize();

    let router!: CommandRouter;
    router = new CommandRouter([
      ...createGeneralCommands(),
      createAlarmCommand(alarmManager),
      ...createVoiceCommands(voiceManager),
      createHelpCommand(() => router),
    ]);
    this.router = router;

    this.client.on(Events.ClientReady, () => {
      this.logger.info(`Logged in as ${this.client.user?.tag ?? "unknown"}`);
      void alarmManager.onReady();
      void voiceManager.onReady();
    });

    this.client.on(Events.MessageCreate, (message) => {
      void router.handleMessage(message);
    });

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      voiceManager.onVoiceStateUpdate(oldState, newState);
    });

    this.client.on(Events.Error, (error) => {
      this.logger.error("Discord client error:", error);
    });

    this.healthServer = new HealthServer({
      host: this.config.healthHost,
      port: this.config.healthPort,
      readTimeoutSeconds: this.config.healthReadTimeoutSeconds,
      isHealthy: () => this.isHealthy(),
    });
    await this.healthServer.start();

    this.healthWatchdog = new HealthWatchdog({
      unreadyExitSeconds: this.config.healthUnreadyExitSeconds,
      isReady: () => this.client.isReady(),
      isClosed: () => this.closed,
      onUnreadyTimeout: async () => {
        await this.close();
        process.exitCode = 1;
      },
    });
    this.healthWatchdog.start();

    await this.client.login(token);
  }

  async close(): Promise<void> {
    if (this.closingPromise) {
      return this.closingPromise;
    }

    this.closed = true;
    this.closingPromise = (async () => {
      this.healthWatchdog?.stop();
      this.healthWatchdog = null;

      if (this.healthServer) {
        await this.healthServer.close();
        this.healthServer = null;
      }

      if (this.alarmManager) {
        await this.alarmManager.unload();
        this.alarmManager = null;
      }

      if (this.voiceManager) {
        await this.voiceManager.unload();
        this.voiceManager = null;
      }

      try {
        this.client.destroy();
      } catch (error) {
        this.logger.error("Error destroying Discord client:", error);
      }

      if (this.redis) {
        try {
          await this.redis.quit();
        } catch (error) {
          this.logger.error("Error closing Redis connection:", error);
        } finally {
          this.redis = null;
        }
      }
    })();

    return this.closingPromise;
  }
}
