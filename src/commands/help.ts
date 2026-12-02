import { EmbedBuilder } from "discord.js";
import type { CommandRouter } from "./router.ts";
import type {
  CommandCategory,
  CommandContext,
  CommandDefinition,
} from "./types.ts";

const CATEGORY_ORDER: readonly CommandCategory[] = [
  "Alarm",
  "General",
  "Voice",
  "Help",
];

function formatCommandDetails(cmd: CommandDefinition): string {
  const lines = [
    `**Cú pháp:** \`${cmd.usage}\``,
    `**Mô tả:** ${cmd.description}`,
  ];
  if (cmd.aliases && cmd.aliases.length > 0) {
    lines.push(`**Aliases:** ${cmd.aliases.map((a) => `\`${a}\``).join(", ")}`);
  }
  if (cmd.subcommands && cmd.subcommands.length > 0) {
    lines.push(
      "**Lệnh con:**",
      ...cmd.subcommands.map(
        (sub) => `- \`${sub.usage}\` — ${sub.description}`,
      ),
    );
  }
  return lines.join("\n");
}

export function createHelpCommand(
  getRouter: () => CommandRouter,
): CommandDefinition {
  return {
    name: "help",
    qualifiedName: "help",
    category: "Help",
    description:
      "Hiển thị danh sách lệnh hoặc hướng dẫn chi tiết cho một lệnh.",
    usage: "thelp [tên lệnh]",
    async execute(ctx: CommandContext): Promise<void> {
      const router = getRouter();
      const query = ctx.rawArgs.trim();

      if (!query) {
        const grouped = new Map<CommandCategory, CommandDefinition[]>();
        for (const cmd of router.getCommands()) {
          const list = grouped.get(cmd.category) ?? [];
          list.push(cmd);
          grouped.set(cmd.category, list);
        }

        const embed = new EmbedBuilder()
          .setTitle("Danh sách lệnh (prefix `t` / `T`)")
          .setColor(0x5865f2)
          .setFooter({ text: "Dùng thelp <tên lệnh> để xem chi tiết." });

        for (const category of CATEGORY_ORDER) {
          const cmds = grouped.get(category);
          if (!cmds || cmds.length === 0) continue;
          const value = cmds
            .map((cmd) => `\`t${cmd.name}\` — ${cmd.description}`)
            .join("\n");
          embed.addFields({ name: category, value });
        }

        await ctx.reply({ embeds: [embed] });
        return;
      }

      const tokens = query.split(/\s+/).filter(Boolean);
      const root = router.findCommand(tokens[0]);
      if (!root) {
        await ctx.reply(`Không tìm thấy lệnh \`${query}\`.`);
        return;
      }

      let target: CommandDefinition = root;
      if (tokens.length >= 2 && root.subcommands) {
        const subToken = tokens[1].toLowerCase();
        const sub = root.subcommands.find(
          (s) =>
            s.name.toLowerCase() === subToken ||
            (s.aliases ?? []).some((a) => a.toLowerCase() === subToken),
        );
        if (!sub) {
          await ctx.reply(`Không tìm thấy lệnh \`${query}\`.`);
          return;
        }
        target = sub;
      }

      const embed = new EmbedBuilder()
        .setTitle(`Hướng dẫn: t${target.qualifiedName}`)
        .setDescription(formatCommandDetails(target))
        .setColor(0x5865f2);

      await ctx.reply({ embeds: [embed] });
    },
  };
}
