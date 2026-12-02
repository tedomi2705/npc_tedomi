import {
  type CommandContext,
  type CommandDefinition,
  MissingRequiredArgumentError,
} from "../../commands/types.ts";

const PICK_ALIAS_ROOTS = [
  "pick",
  "wahlen",
  "waehlen",
  "wybierz",
  "choisir",
  "elegir",
] as const;

export const PICK_ALIASES: readonly string[] = [
  ...PICK_ALIAS_ROOTS.map((root) => `${root}:`),
  ...PICK_ALIAS_ROOTS.slice(1),
];

export function createPickCommand(
  randomFn: () => number = Math.random,
): CommandDefinition {
  return {
    name: "pick",
    qualifiedName: "pick",
    aliases: PICK_ALIASES,
    category: "General",
    description:
      "Chọn ngẫu nhiên một lựa chọn từ danh sách phân tách bằng dấu phẩy.",
    usage: "tpick <lựa chọn 1>, <lựa chọn 2>, ...",
    async execute(ctx: CommandContext): Promise<void> {
      if (!ctx.rawArgs) {
        throw new MissingRequiredArgumentError("choices", "pick");
      }

      const options = ctx.rawArgs
        .split(",")
        .map((choice) => choice.trim())
        .filter((choice) => choice.length > 0);

      if (options.length === 0) {
        await ctx.reply(
          "Vui lòng cung cấp ít nhất một lựa chọn, phân tách bằng dấu phẩy.",
        );
        return;
      }

      const selected = options[Math.floor(randomFn() * options.length)];
      await ctx.reply({
        content: `Tôi chọn: ${selected}`,
        allowedMentions: { parse: [], repliedUser: false },
      });
    },
  };
}

export const pickCommand = createPickCommand();
