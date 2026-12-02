import { ChannelType, DiscordAPIError, PermissionsBitField } from "discord.js";
import {
  ChannelNotFoundError,
  type CommandContext,
  type CommandDefinition,
} from "../../commands/types.ts";
import { createLogger } from "../../logger.ts";
import {
  isVoiceTargetChannel,
  type VoiceManager,
  type VoiceTargetChannelLike,
} from "./manager.ts";

const logger = createLogger("npc.voice.commands");

export interface GuildVoiceChannelWithPerms extends VoiceTargetChannelLike {
  userLimit: number;
  members: { size: number };
  toString(): string;
  permissionsFor(member: unknown): {
    has(permission: bigint): boolean;
  } | null;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === "AbortError" ||
    error.name === "TimeoutError" ||
    error.message.toLowerCase().includes("aborted") ||
    error.message.toLowerCase().includes("timed out")
  );
}

export function resolveGuildVoiceChannelArg(
  guild: NonNullable<CommandContext["message"]["guild"]>,
  rawArg: string,
): GuildVoiceChannelWithPerms | null {
  const trimmed = rawArg.trim();
  const mentionMatch = /^<#(\d+)>$/.exec(trimmed);
  const idCandidate = mentionMatch
    ? mentionMatch[1]
    : /^\d+$/.test(trimmed)
      ? trimmed
      : null;

  if (idCandidate) {
    const ch = guild.channels.cache.get(idCandidate);
    if (isVoiceTargetChannel(ch)) {
      return ch as unknown as GuildVoiceChannelWithPerms;
    }
    return null;
  }

  let caseInsensitiveMatch: GuildVoiceChannelWithPerms | null = null;
  const lowerName = trimmed.toLowerCase();
  for (const ch of guild.channels.cache.values()) {
    if (
      ch.type !== ChannelType.GuildVoice &&
      ch.type !== ChannelType.GuildStageVoice
    ) {
      continue;
    }
    if (ch.name === trimmed) {
      return ch as unknown as GuildVoiceChannelWithPerms;
    }
    if (!caseInsensitiveMatch && ch.name.toLowerCase() === lowerName) {
      caseInsensitiveMatch = ch as unknown as GuildVoiceChannelWithPerms;
    }
  }
  return caseInsensitiveMatch;
}

export function createVoiceCommands(
  manager: VoiceManager,
): CommandDefinition[] {
  const joinCommand: CommandDefinition = {
    name: "join",
    qualifiedName: "join",
    category: "Voice",
    description:
      "Kênh voice muốn bot tham gia; bỏ trống để dùng kênh hiện tại.",
    usage: "tjoin [kênh voice]",
    guildOnly: true,
    async execute(ctx: CommandContext): Promise<void> {
      const guild = ctx.message.guild;
      if (!guild) {
        return;
      }

      let channel: GuildVoiceChannelWithPerms | null = null;
      if (!ctx.rawArgs) {
        const authorChannel = ctx.message.member?.voice?.channel;
        if (isVoiceTargetChannel(authorChannel)) {
          channel = authorChannel as unknown as GuildVoiceChannelWithPerms;
        } else {
          await ctx.reply(
            "Bạn phải ở trong một kênh voice hoặc chỉ định một kênh.",
          );
          return;
        }
      } else {
        channel = resolveGuildVoiceChannelArg(guild, ctx.rawArgs);
        if (!channel) {
          throw new ChannelNotFoundError(ctx.rawArgs);
        }
      }

      const me = guild.members.me;
      if (me) {
        const perms = channel.permissionsFor(me);
        if (
          !perms ||
          !perms.has(PermissionsBitField.Flags.ViewChannel) ||
          !perms.has(PermissionsBitField.Flags.Connect)
        ) {
          await ctx.reply(
            `Bot không có quyền xem hoặc kết nối vào ${channel}.`,
          );
          return;
        }

        const alreadyInChannel = me.voice?.channelId === channel.id;
        if (
          channel.userLimit > 0 &&
          channel.members.size >= channel.userLimit &&
          !alreadyInChannel &&
          !perms.has(PermissionsBitField.Flags.MoveMembers) &&
          !perms.has(PermissionsBitField.Flags.Administrator)
        ) {
          await ctx.reply(`Kênh ${channel} đã đầy.`);
          return;
        }
      }

      try {
        await manager.joinChannel(guild.id, channel);
      } catch (error) {
        if (isTimeoutError(error)) {
          await ctx.reply(
            `Hết thời gian kết nối vào ${channel}, vui lòng thử lại.`,
          );
          return;
        }
        if (error instanceof DiscordAPIError) {
          logger.warn(
            `Failed joining channel ${channel.id} in guild ${guild.id}:`,
            error,
          );
          await ctx.reply(`Không thể vào ${channel}: ${error.message}`);
          return;
        }
        logger.error(
          `Unexpected error joining channel ${channel.id} in guild ${guild.id}:`,
          error,
        );
        await ctx.reply(`Đã xảy ra lỗi khi vào ${channel}.`);
        return;
      }

      await ctx.reply(`Đã vào ${channel}`);
    },
  };

  const leaveCommand: CommandDefinition = {
    name: "leave",
    qualifiedName: "leave",
    category: "Voice",
    description:
      "Rời khỏi kênh voice hiện tại và xoá trạng thái tự kết nối lại.",
    usage: "tleave",
    guildOnly: true,
    async execute(ctx: CommandContext): Promise<void> {
      const guildId = ctx.message.guildId;
      if (!guildId) {
        return;
      }

      const left = await manager.leaveGuild(guildId);
      if (!left) {
        await ctx.reply("Đang không ở trong room nào cả.");
        return;
      }

      await ctx.reply("Đã rời room");
    },
  };

  return [joinCommand, leaveCommand];
}
