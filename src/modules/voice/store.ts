import { createLogger, type Logger } from "../../logger.ts";
import { createRedisClient, type RedisLike } from "../../utils/redis.ts";

const logger = createLogger("npc.voice.store");

export class VoiceChannelStore {
  readonly key: string;
  readonly redis: RedisLike;
  private readonly ownsRedis: boolean;
  private readonly log: Logger;

  constructor(
    options: { redisClient?: RedisLike; key?: string; logger?: Logger } = {},
  ) {
    this.key =
      options.key ??
      process.env.VOICE_CHANNELS_REDIS_KEY ??
      "npc:voice_channels";
    this.log = options.logger ?? logger;
    if (options.redisClient) {
      this.redis = options.redisClient;
      this.ownsRedis = false;
    } else {
      const redisUrl = process.env.REDIS_URL;
      if (!redisUrl) {
        throw new Error("REDIS_URL environment variable is required");
      }
      this.redis = createRedisClient(redisUrl);
      this.ownsRedis = true;
    }
  }

  async ping(): Promise<void> {
    await this.redis.ping();
  }

  async loadAll(): Promise<Map<string, string>> {
    const channels = new Map<string, string>();
    let savedChannels: Record<string, string>;
    try {
      savedChannels = await this.redis.hgetall(this.key);
    } catch (error) {
      this.log.error("Failed loading voice channel DB from Redis", error);
      return channels;
    }

    for (const [rawGuildId, rawChannelId] of Object.entries(savedChannels)) {
      if (!/^\d+$/.test(rawGuildId) || !/^\d+$/.test(String(rawChannelId))) {
        this.log.warn(
          `Skipping invalid voice channel mapping in Redis: ${rawGuildId} -> ${rawChannelId}`,
        );
        continue;
      }
      channels.set(rawGuildId, String(rawChannelId));
    }
    return channels;
  }

  async setChannel(guildId: string, channelId: string): Promise<void> {
    await this.redis.hset(this.key, guildId, channelId);
  }

  async deleteChannel(guildId: string): Promise<void> {
    await this.redis.hdel(this.key, guildId);
  }

  async close(): Promise<void> {
    if (this.ownsRedis) {
      await this.redis.quit();
    }
  }
}
