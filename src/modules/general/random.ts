import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";

export const randomCommand: CommandDefinition = {
  name: "random",
  qualifiedName: "random",
  category: "General",
  description: "Chọn ngẫu nhiên một người bạn.",
  usage: "trandom",
  async execute(ctx: CommandContext): Promise<void> {
    await ctx.reply("1 bạn ngẫu nhiên: <@208174648657969152>");
  },
};
