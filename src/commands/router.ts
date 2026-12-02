import { createLogger, type Logger } from "../logger.ts";
import {
  BadArgumentError,
  ChannelNotFoundError,
  type CommandContext,
  type CommandDefinition,
  createCommandContext,
  MissingRequiredArgumentError,
  NoPrivateMessageError,
  type ReplyTarget,
} from "./types.ts";

export interface RoutableMessage extends ReplyTarget {
  content: string;
  author: ReplyTarget["author"] & { bot: boolean };
}

function splitFirstToken(text: string): [string, string] {
  const trimmed = text.trimStart();
  if (!trimmed) {
    return ["", ""];
  }
  const match = /^(\S+)([\s\S]*)$/.exec(trimmed);
  if (!match) {
    return ["", ""];
  }
  return [match[1], match[2].trimStart()];
}

export class CommandRouter {
  private readonly commands: CommandDefinition[] = [];
  private readonly lookup = new Map<string, CommandDefinition>();
  private readonly logger: Logger;

  constructor(
    commands: readonly CommandDefinition[] = [],
    logger = createLogger("npc.router"),
  ) {
    this.logger = logger;
    for (const command of commands) {
      this.register(command);
    }
  }

  register(command: CommandDefinition): void {
    this.commands.push(command);
    this.lookup.set(command.name.toLowerCase(), command);
    for (const alias of command.aliases ?? []) {
      this.lookup.set(alias.toLowerCase(), command);
    }
  }

  getCommands(): readonly CommandDefinition[] {
    return this.commands;
  }

  findCommand(nameOrAlias: string): CommandDefinition | undefined {
    return this.lookup.get(nameOrAlias.toLowerCase());
  }

  resolveInvocation(
    content: string,
  ): { command: CommandDefinition; rawArgs: string } | null {
    if (!content.startsWith("t") && !content.startsWith("T")) {
      return null;
    }

    const withoutPrefix = content.slice(1).trimStart();
    if (!withoutPrefix) {
      return null;
    }

    const [headToken, restAfterHead] = splitFirstToken(withoutPrefix);
    const rootCommand = this.lookup.get(headToken.toLowerCase());
    if (!rootCommand) {
      return null;
    }

    if (
      rootCommand.subcommands &&
      rootCommand.subcommands.length > 0 &&
      restAfterHead
    ) {
      const [subToken, restAfterSub] = splitFirstToken(restAfterHead);
      const lowerSub = subToken.toLowerCase();
      const subCommand = rootCommand.subcommands.find(
        (sub) =>
          sub.name.toLowerCase() === lowerSub ||
          (sub.aliases ?? []).some((a) => a.toLowerCase() === lowerSub),
      );
      if (subCommand) {
        return { command: subCommand, rawArgs: restAfterSub };
      }
    }

    return { command: rootCommand, rawArgs: restAfterHead };
  }

  async handleMessage(message: RoutableMessage): Promise<boolean> {
    if (message.author.bot) {
      return false;
    }

    const resolved = this.resolveInvocation(message.content);
    if (!resolved) {
      return false;
    }

    const { command, rawArgs } = resolved;
    const ctx = createCommandContext(message, command, rawArgs);

    try {
      if (command.guildOnly && !message.inGuild()) {
        throw new NoPrivateMessageError();
      }
      await command.execute(ctx);
      return true;
    } catch (error) {
      await this.handleCommandError(ctx, error);
      return true;
    }
  }

  async handleCommandError(ctx: CommandContext, error: unknown): Promise<void> {
    if (error instanceof NoPrivateMessageError) {
      await ctx.reply("Lệnh này chỉ dùng được trong server.");
      return;
    }
    if (error instanceof MissingRequiredArgumentError) {
      await ctx.reply(
        `Thiếu tham số \`${error.paramName}\`. Dùng \`thelp ${error.qualifiedName}\` để xem cú pháp.`,
      );
      return;
    }
    if (error instanceof ChannelNotFoundError) {
      await ctx.reply("Không tìm thấy kênh voice đó.");
      return;
    }
    if (error instanceof BadArgumentError) {
      await ctx.reply(
        `Tham số không hợp lệ. Dùng \`thelp ${error.qualifiedName}\` để xem cú pháp.`,
      );
      return;
    }

    this.logger.error(
      `Unhandled error in command ${ctx.command.qualifiedName}:`,
      error,
    );
  }
}
