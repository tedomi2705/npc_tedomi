import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";

export const zypageCommand: CommandDefinition = {
  name: "zypage",
  qualifiedName: "zypage",
  category: "General",
  description: "Gửi link Zypage.",
  usage: "tzypage",
  async execute(ctx: CommandContext): Promise<void> {
    await ctx.reply("https://zypage.com/tedomi");
  },
};
