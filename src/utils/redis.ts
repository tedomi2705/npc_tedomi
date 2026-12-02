import Redis from "ioredis";

export interface RedisLike {
  ping(): Promise<string>;
  hgetall(key: string): Promise<Record<string, string>>;
  hget(key: string, field: string): Promise<string | null>;
  hset(key: string, field: string, value: string): Promise<number | string>;
  hdel(key: string, field: string): Promise<number>;
  hexists(key: string, field: string): Promise<number>;
  quit(): Promise<unknown>;
}

/**
 * Create an ioredis client configured for standard redis:// and Upstash rediss:// URLs.
 */
export function createRedisClient(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    lazyConnect: false,
  });
}
