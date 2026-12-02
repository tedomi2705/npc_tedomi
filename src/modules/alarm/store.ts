import { createLogger, type Logger } from "../../logger.ts";
import { createRedisClient, type RedisLike } from "../../utils/redis.ts";

const logger = createLogger("npc.alarm.store");

export interface AlarmRecord {
  alarmId: string;
  dueAt: number;
  channelId: string;
  authorId: string;
  message: string;
  messageLink: string | null;
}

const SNOWFLAKE_KEYS = new Set(["channel_id", "author_id"]);

/**
 * Quotes bare integer values for channel_id/author_id before JSON.parse so 64-bit
 * snowflakes written as JSON numbers by Python do not lose precision in IEEE-754.
 */
export function quoteSnowflakeFields(raw: string): string {
  let out = "";
  let i = 0;
  let lastStringKey: string | null = null;
  let activeKey: string | null = null;

  while (i < raw.length) {
    const ch = raw[i];

    if (ch === '"') {
      const start = i;
      i += 1;
      let escaped = false;
      while (i < raw.length) {
        const c = raw[i];
        i += 1;
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          break;
        }
      }
      const literal = raw.slice(start, i);
      out += literal;

      let lookahead = i;
      while (lookahead < raw.length && /\s/.test(raw[lookahead])) {
        lookahead += 1;
      }
      if (raw[lookahead] === ":") {
        try {
          lastStringKey = JSON.parse(literal) as string;
        } catch {
          lastStringKey = null;
        }
      } else {
        lastStringKey = null;
        activeKey = null;
      }
      continue;
    }

    if (ch === ":") {
      out += ch;
      activeKey = lastStringKey;
      lastStringKey = null;
      i += 1;
      continue;
    }

    if (ch === "," || ch === "}" || ch === "]" || ch === "{" || ch === "[") {
      out += ch;
      activeKey = null;
      lastStringKey = null;
      i += 1;
      continue;
    }

    if (activeKey && SNOWFLAKE_KEYS.has(activeKey) && ch >= "0" && ch <= "9") {
      const numMatch = /^\d+/.exec(raw.slice(i));
      if (numMatch) {
        const nextChar = raw[i + numMatch[0].length];
        if (nextChar !== "." && nextChar !== "e" && nextChar !== "E") {
          out += `"${numMatch[0]}"`;
          i += numMatch[0].length;
          activeKey = null;
          continue;
        }
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

function parseSnowflake(value: unknown, fieldName: string): string {
  const str =
    typeof value === "string"
      ? value
      : typeof value === "number"
        ? String(value)
        : "";
  if (!/^\d+$/.test(str)) {
    throw new Error(`Invalid snowflake for ${fieldName}`);
  }
  return str;
}

export function serializeAlarmRecord(record: AlarmRecord): string {
  return JSON.stringify({
    due_at: record.dueAt,
    channel_id: record.channelId,
    author_id: record.authorId,
    message: record.message,
    message_link: record.messageLink,
  });
}

export function parseAlarmRecord(alarmId: string, raw: string): AlarmRecord {
  const safeJson = quoteSnowflakeFields(raw);
  const parsed: unknown = JSON.parse(safeJson);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Alarm payload must be a JSON object");
  }

  const payload = parsed as Record<string, unknown>;
  const dueAt = Number(payload.due_at);
  if (!Number.isFinite(dueAt)) {
    throw new Error("Invalid due_at");
  }

  const channelId = parseSnowflake(payload.channel_id, "channel_id");
  const authorId = parseSnowflake(payload.author_id, "author_id");

  if (payload.message === undefined || payload.message === null) {
    throw new Error("Missing message");
  }
  const message = String(payload.message);

  const rawLink = payload.message_link;
  const messageLink =
    rawLink !== undefined && rawLink !== null ? String(rawLink) : null;

  return {
    alarmId,
    dueAt,
    channelId,
    authorId,
    message,
    messageLink,
  };
}

export class AlarmStore {
  readonly key: string;
  readonly redis: RedisLike;
  private readonly ownsRedis: boolean;
  private readonly log: Logger;

  constructor(
    options: { redisClient?: RedisLike; key?: string; logger?: Logger } = {},
  ) {
    this.key = options.key ?? process.env.ALARMS_REDIS_KEY ?? "npc:alarms";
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

  async loadAll(): Promise<AlarmRecord[]> {
    const savedAlarms = await this.redis.hgetall(this.key);
    const records: AlarmRecord[] = [];
    for (const [alarmId, rawAlarm] of Object.entries(savedAlarms)) {
      try {
        records.push(parseAlarmRecord(alarmId, rawAlarm));
      } catch {
        this.log.warn(`Deleting invalid alarm payload: ${alarmId}`);
        await this.redis.hdel(this.key, alarmId);
      }
    }
    return records;
  }

  async getRaw(alarmId: string): Promise<string | null> {
    return this.redis.hget(this.key, alarmId);
  }

  async save(record: AlarmRecord): Promise<void> {
    await this.redis.hset(
      this.key,
      record.alarmId,
      serializeAlarmRecord(record),
    );
  }

  async delete(alarmId: string): Promise<void> {
    await this.redis.hdel(this.key, alarmId);
  }

  async exists(alarmId: string): Promise<boolean> {
    const res = await this.redis.hexists(this.key, alarmId);
    return res !== 0;
  }

  async close(): Promise<void> {
    if (this.ownsRedis) {
      await this.redis.quit();
    }
  }
}
