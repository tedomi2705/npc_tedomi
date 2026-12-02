import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";

export const lietCommand: CommandDefinition = {
  name: "liet",
  qualifiedName: "liet",
  category: "General",
  description: "Gửi emoji TLiet.",
  usage: "tliet",
  async execute(ctx: CommandContext): Promise<void> {
    await ctx.reply("<:TLiet:1433781478847807620>");
  },
};
