import type { Message, MessageReplyOptions } from "discord.js";

export type CommandCategory = "Alarm" | "General" | "Voice" | "Help";

export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class NoPrivateMessageError extends CommandError {
  constructor() {
    super("This command cannot be used in private messages.");
  }
}

export class MissingRequiredArgumentError extends CommandError {
  readonly paramName: string;
  readonly qualifiedName: string;

  constructor(paramName: string, qualifiedName: string) {
    super(`Missing required argument: ${paramName}`);
    this.paramName = paramName;
    this.qualifiedName = qualifiedName;
  }
}

export class ChannelNotFoundError extends CommandError {
  readonly input: string;

  constructor(input: string) {
    super(`Channel not found: ${input}`);
    this.input = input;
  }
}

export class BadArgumentError extends CommandError {
  readonly qualifiedName: string;

  constructor(qualifiedName: string, message = "Bad argument.") {
    super(message);
    this.qualifiedName = qualifiedName;
  }
}

export interface CommandDefinition {
  name: string;
  qualifiedName: string;
  aliases?: readonly string[];
  category: CommandCategory;
  description: string;
  usage: string;
  guildOnly?: boolean;
  subcommands?: readonly CommandDefinition[];
  execute(ctx: CommandContext): Promise<void>;
}

export interface ReplyTarget {
  author: { id: string; bot?: boolean; toString(): string };
  channel: { id: string };
  guild: Message["guild"];
  guildId: Message["guildId"];
  member: Message["member"];
  url?: string;
  inGuild(): boolean;
  reply(options: string | MessageReplyOptions): Promise<unknown>;
}

export interface CommandContext {
  message: ReplyTarget;
  command: CommandDefinition;
  rawArgs: string;
  reply(contentOrOptions: string | MessageReplyOptions): Promise<unknown>;
}

export function createCommandContext(
  message: ReplyTarget,
  command: CommandDefinition,
  rawArgs: string,
): CommandContext {
  return {
    message,
    command,
    rawArgs,
    reply(contentOrOptions: string | MessageReplyOptions): Promise<unknown> {
      if (typeof contentOrOptions === "string") {
        return message.reply({
          content: contentOrOptions,
          allowedMentions: { repliedUser: false },
        });
      }
      return message.reply({
        ...contentOrOptions,
        allowedMentions: contentOrOptions.allowedMentions ?? {
          repliedUser: false,
        },
      });
    },
  };
}
