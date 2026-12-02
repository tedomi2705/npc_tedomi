import { randomUUID } from "node:crypto";
import { EmbedBuilder } from "discord.js";
import type { CommandContext } from "../../commands/types.ts";
import { createLogger, type Logger } from "../../logger.ts";
import {
  AbortError,
  defaultClock,
  delay,
  type TimerClock,
  waitUntil,
} from "../../utils/timer.ts";
import { type AlarmRecord, AlarmStore, parseAlarmRecord } from "./store.ts";

export const MAX_ALARM_SECONDS = 30 * 24 * 60 * 60;
export const MAX_ALARM_LIST_ITEMS = 20;
export const MAX_ALARM_LIST_MESSAGE_LENGTH = 120;
export const ALARM_SEND_RETRY_DELAYS = [5, 15, 30] as const;

const PERMANENT_DISCORD_ERROR_CODES = new Set([10003, 50001, 50013]);

export interface SendableChannelLike {
  send(options: {
    content: string;
    allowedMentions: { parse: []; users: string[] };
  }): Promise<unknown>;
}

export interface AlarmBotClient {
  channels: {
    cache: {
      get(id: string): unknown;
    };
    fetch(id: string): Promise<unknown>;
  };
}

export function formatAlarmListTarget(
  message: string,
  messageLink?: string | null,
): string {
  if (messageLink) {
    return `[nội dung](${messageLink})`;
  }

  let sanitized = message.replace(/\n/g, " ").replace(/`/g, "'");
  if (sanitized.length > MAX_ALARM_LIST_MESSAGE_LENGTH) {
    sanitized = `${sanitized.slice(0, MAX_ALARM_LIST_MESSAGE_LENGTH - 3)}...`;
  }
  return sanitized;
}

export function parseAlarmDuration(duration: string): number {
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 60 * 60,
    d: 24 * 60 * 60,
  };

  const cleaned = duration.trim().toLowerCase();
  let seconds = 0;
  let position = 0;
  const regex = /(\d+)([smhd])/g;

  for (const match of cleaned.matchAll(regex)) {
    if (match.index !== position) {
      throw new Error("Thời gian không hợp lệ.");
    }
    const value = Number.parseInt(match[1], 10);
    const unit = match[2];
    seconds += value * multipliers[unit];
    position += match[0].length;
  }

  if (position !== cleaned.length) {
    throw new Error("Thời gian không hợp lệ.");
  }

  if (seconds <= 0 || seconds > MAX_ALARM_SECONDS) {
    throw new Error("Thời gian không hợp lệ.");
  }

  return seconds;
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

function isSendableChannel(channel: unknown): channel is SendableChannelLike {
  return (
    typeof channel === "object" &&
    channel !== null &&
    "send" in channel &&
    typeof (channel as SendableChannelLike).send === "function"
  );
}

export class AlarmManager {
  readonly alarmTasks = new Map<string, AbortController>();
  alarmsLoaded = false;

  private readonly client: AlarmBotClient;
  private readonly store: AlarmStore;
  private readonly clock: TimerClock;
  private readonly logger: Logger;

  constructor(
    client: AlarmBotClient,
    options: { store?: AlarmStore; clock?: TimerClock; logger?: Logger } = {},
  ) {
    this.client = client;
    this.store = options.store ?? new AlarmStore();
    this.clock = options.clock ?? defaultClock;
    this.logger = options.logger ?? createLogger("npc.alarm");
  }

  async onReady(): Promise<void> {
    if (this.alarmsLoaded) {
      return;
    }
    if (await this.loadAlarms()) {
      this.alarmsLoaded = true;
    }
  }

  async unload(): Promise<void> {
    for (const controller of this.alarmTasks.values()) {
      controller.abort();
    }
    this.alarmTasks.clear();
    await this.store.close();
  }

  async loadAlarms(): Promise<boolean> {
    let records: AlarmRecord[];
    try {
      records = await this.store.loadAll();
    } catch (error) {
      this.logger.error("Failed loading alarms from Redis", error);
      return false;
    }

    for (const record of records) {
      if (this.alarmTasks.has(record.alarmId)) {
        continue;
      }
      this.scheduleAlarm(record);
    }
    return true;
  }

  scheduleAlarm(record: AlarmRecord): AbortController {
    const controller = new AbortController();
    this.alarmTasks.set(record.alarmId, controller);

    void (async () => {
      try {
        await waitUntil(record.dueAt * 1000, controller.signal, this.clock);
        await this.sendAlarm(record, controller.signal);
      } catch (error) {
        if (!(error instanceof AbortError)) {
          this.logger.error(
            `Unexpected error in scheduled alarm ${record.alarmId}:`,
            error,
          );
        }
      } finally {
        if (this.alarmTasks.get(record.alarmId) === controller) {
          this.alarmTasks.delete(record.alarmId);
        }
      }
    })();

    return controller;
  }

  async sendAlarm(record: AlarmRecord, signal?: AbortSignal): Promise<void> {
    const attempts: ReadonlyArray<number | null> = [
      null,
      ...ALARM_SEND_RETRY_DELAYS,
    ];

    for (let idx = 0; idx < attempts.length; idx += 1) {
      const retryDelay = attempts[idx];
      if (retryDelay !== null) {
        await delay(retryDelay * 1000, signal, this.clock);
      }
      if (signal?.aborted) {
        return;
      }

      try {
        let channel = this.client.channels.cache.get(record.channelId);
        if (!channel) {
          channel = await this.client.channels.fetch(record.channelId);
        }
        if (!isSendableChannel(channel)) {
          this.logger.warn(
            `Removing undeliverable alarm ${record.alarmId} for non-sendable channel ${record.channelId}`,
          );
          await this.store.delete(record.alarmId);
          return;
        }

        await channel.send({
          content: `<@${record.authorId}> nhắc nè: ${record.message}`,
          allowedMentions: {
            parse: [],
            users: [record.authorId],
          },
        });
        await this.store.delete(record.alarmId);
        return;
      } catch (error) {
        if (error instanceof AbortError) {
          throw error;
        }
        if (isPermanentDiscordError(error)) {
          this.logger.warn(
            `Removing undeliverable alarm ${record.alarmId} for channel ${record.channelId}:`,
            error,
          );
          await this.store.delete(record.alarmId);
          return;
        }
        if (idx + 1 < attempts.length) {
          this.logger.warn(
            `Transient error sending alarm ${record.alarmId} (attempt ${idx + 1}/${attempts.length}):`,
            error,
          );
          continue;
        }
        this.logger.error(
          `Failed sending alarm ${record.alarmId} after ${attempts.length} attempts; keeping in Redis:`,
          error,
        );
        return;
      }
    }
  }

  private async newAlarmId(): Promise<string> {
    for (let i = 0; i < 5; i += 1) {
      const alarmId = randomUUID().replace(/-/g, "").slice(0, 8);
      if (!(await this.store.exists(alarmId))) {
        return alarmId;
      }
    }
    return randomUUID();
  }

  async createAlarm(
    ctx: CommandContext,
    duration: string,
    message: string,
  ): Promise<void> {
    let seconds: number;
    try {
      seconds = parseAlarmDuration(duration);
    } catch {
      await ctx.reply(
        "Thời gian hợp lệ: `s`, `m`, `h`, `d`. Ví dụ: `3m`, `6h`, `3h6m`. Tối đa 30 ngày.",
      );
      return;
    }

    const alarmId = await this.newAlarmId();
    const dueAt = this.clock.now() / 1000 + seconds;
    const record: AlarmRecord = {
      alarmId,
      dueAt,
      channelId: ctx.message.channel.id,
      authorId: ctx.message.author.id,
      message: message.trim(),
      messageLink: ctx.message.url ?? null,
    };

    await this.store.save(record);
    this.scheduleAlarm(record);

    await ctx.reply(
      `Đã đặt nhắc sau <t:${Math.floor(dueAt)}:R>. ID: \`${alarmId}\`. Huỷ bằng \`talarm unset ${alarmId}\`.`,
    );
  }

  async listAlarms(ctx: CommandContext): Promise<void> {
    let records: AlarmRecord[];
    try {
      records = await this.store.loadAll();
    } catch (error) {
      this.logger.error("Failed listing alarms from Redis", error);
      await ctx.reply("Không đọc được danh sách alarm.");
      return;
    }

    const alarms = records.filter(
      (record) => record.authorId === ctx.message.author.id,
    );

    if (alarms.length === 0) {
      const embed = new EmbedBuilder()
        .setTitle("Alarm hiện tại của bạn")
        .setDescription("Bạn chưa có alarm nào.")
        .setColor(0x5865f2);
      await ctx.reply({ embeds: [embed] });
      return;
    }

    alarms.sort((a, b) => a.dueAt - b.dueAt);
    const lines = alarms.slice(0, MAX_ALARM_LIST_ITEMS).map((record) => {
      const target = formatAlarmListTarget(record.message, record.messageLink);
      return `- \`${record.alarmId}\` - <t:${Math.floor(record.dueAt)}:R> - ${target}`;
    });

    if (alarms.length > MAX_ALARM_LIST_ITEMS) {
      lines.push(
        `- ... và ${alarms.length - MAX_ALARM_LIST_ITEMS} alarm khác.`,
      );
    }

    const embed = new EmbedBuilder()
      .setTitle("Alarm hiện tại của bạn")
      .setDescription(lines.join("\n"))
      .setColor(0x5865f2);

    await ctx.reply({ embeds: [embed] });
  }

  async unsetAlarm(
    ctx: CommandContext,
    rawAlarmId?: string | null,
  ): Promise<void> {
    const alarmId = (rawAlarmId ?? "").trim();
    if (!alarmId) {
      await ctx.reply("Cú pháp: `talarm unset [id]`.");
      return;
    }

    const rawAlarm = await this.store.getRaw(alarmId);
    if (rawAlarm === null) {
      await ctx.reply("Không tìm thấy alarm đó.");
      return;
    }

    let record: AlarmRecord;
    try {
      record = parseAlarmRecord(alarmId, rawAlarm);
    } catch {
      this.logger.warn(
        `Deleting corrupt alarm payload during unset: ${alarmId}`,
      );
      await this.store.delete(alarmId);
      const controller = this.alarmTasks.get(alarmId);
      if (controller) {
        this.alarmTasks.delete(alarmId);
        controller.abort();
      }
      await ctx.reply(`Dữ liệu alarm \`${alarmId}\` bị lỗi và đã được xoá.`);
      return;
    }

    if (record.authorId !== ctx.message.author.id) {
      await ctx.reply("Bạn chỉ có thể huỷ alarm của chính bạn.");
      return;
    }

    await this.store.delete(alarmId);
    const controller = this.alarmTasks.get(alarmId);
    if (controller) {
      this.alarmTasks.delete(alarmId);
      controller.abort();
    }

    await ctx.reply(`Đã huỷ alarm \`${alarmId}\`.`);
  }
}
