import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";
import type { AlarmManager } from "./manager.ts";

export function createAlarmCommand(manager: AlarmManager): CommandDefinition {
  const listCommand: CommandDefinition = {
    name: "list",
    qualifiedName: "alarm list",
    category: "Alarm",
    description: "Xem danh sách alarm đang chờ của bạn.",
    usage: "talarm list",
    async execute(ctx: CommandContext): Promise<void> {
      await manager.listAlarms(ctx);
    },
  };

  const unsetCommand: CommandDefinition = {
    name: "unset",
    qualifiedName: "alarm unset",
    category: "Alarm",
    description: "Huỷ một alarm theo ID.",
    usage: "talarm unset <id>",
    async execute(ctx: CommandContext): Promise<void> {
      await manager.unsetAlarm(ctx, ctx.rawArgs);
    },
  };

  return {
    name: "alarm",
    qualifiedName: "alarm",
    category: "Alarm",
    description: "Đặt nhắc hẹn (hỗ trợ s, m, h, d; tối đa 30 ngày).",
    usage: "talarm <thời gian> <nội dung> | talarm list | talarm unset <id>",
    subcommands: [listCommand, unsetCommand],
    async execute(ctx: CommandContext): Promise<void> {
      if (!ctx.rawArgs) {
        await ctx.reply(
          "Cú pháp: `talarm [thời gian] [nội dung]`, ví dụ `talarm 3m uống nước`." +
            "\nXem alarm: `talarm list`." +
            "\nHuỷ alarm: `talarm unset [id]`.",
        );
        return;
      }

      const match = /^(\S+)([\s\S]*)$/.exec(ctx.rawArgs);
      if (!match) {
        await ctx.reply(
          "Cú pháp: `talarm [thời gian] [nội dung]`, ví dụ `talarm 3m uống nước`.",
        );
        return;
      }

      const duration = match[1];
      const message = match[2].trim();
      if (!message) {
        await ctx.reply(
          "Cú pháp: `talarm [thời gian] [nội dung]`, ví dụ `talarm 3m uống nước`.",
        );
        return;
      }

      await manager.createAlarm(ctx, duration, message);
    },
  };
}
