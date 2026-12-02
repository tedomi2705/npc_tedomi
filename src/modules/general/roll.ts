import {
  type CommandContext,
  type CommandDefinition,
  MissingRequiredArgumentError,
} from "../../commands/types.ts";

function parseStrictInt(raw: string): number | null {
  if (!/^[+-]?\d+$/.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return null;
  }
  return value;
}

export function createRollCommand(
  randomIntFn: (min: number, max: number) => number = (min, max) =>
    Math.floor(Math.random() * (max - min + 1)) + min,
): CommandDefinition {
  return {
    name: "roll",
    qualifiedName: "roll",
    category: "General",
    description: "Lắc số ngẫu nhiên trong khoảng số_đầu,số_cuối. Ví dụ: 1,100.",
    usage: "troll <số_đầu>,<số_cuối>",
    async execute(ctx: CommandContext): Promise<void> {
      if (!ctx.rawArgs) {
        throw new MissingRequiredArgumentError("choices", "roll");
      }

      const parts = ctx.rawArgs
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);

      if (parts.length !== 2) {
        await ctx.reply("Cú pháp: `troll [số_đầu],[số_cuối]`");
        return;
      }

      const start = parseStrictInt(parts[0]);
      const end = parseStrictInt(parts[1]);
      if (start === null || end === null) {
        await ctx.reply("Cú pháp: `troll [số_đầu],[số_cuối]`");
        return;
      }

      if (start >= end) {
        await ctx.reply("Số đầu phải nhỏ hơn số cuối.");
        return;
      }

      const result = randomIntFn(start, end);
      await ctx.reply(`Bạn đã lắc được: ${result}`);
    },
  };
}

export const rollCommand = createRollCommand();
