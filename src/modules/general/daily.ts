import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";

export const dailyCommand: CommandDefinition = {
  name: "daily",
  qualifiedName: "daily",
  category: "General",
  description: "Nhận quà hằng ngày (hoặc không).",
  usage: "tdaily",
  async execute(ctx: CommandContext): Promise<void> {
    await ctx.reply(
      `${ctx.message.author}, bạn đã nhận được không gì cả eheheeh\nchơi \`odaily\` hay \`ndaily\` kia kìa`,
    );
  },
};
