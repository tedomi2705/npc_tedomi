import type {
  CommandContext,
  CommandDefinition,
} from "../../commands/types.ts";

export const DEFAULT_QR_URL =
  "https://media.discordapp.net/attachments/1397095003976761364/1518569526927691866/" +
  "6EF5B40C-E105-4F9B-9AB3-AEF171005249.png" +
  "?ex=6a3a6594&is=6a391414&hm=68461a80acba17061f85feb8b46774887af892fb8f1cd9979c803b0813340a9f" +
  "&=&format=webp&quality=lossless&width=640&height=960";

export const QR_TARGETS: ReadonlyArray<readonly [ReadonlySet<string>, string]> =
  [
    [
      new Set(["td", "duong", "<@466503036316155915>"]),
      "https://media.discordapp.net/attachments/1435001187505275033/1542102703348650024/IMG_9339.png?ex=6a90028f&is=6a8eb10f&hm=ba24742bcedeaad6fdb02849a125d6e329249cd3bf86458836bfecccfc9637aa&=&format=webp&quality=lossless&width=474&height=1024",
    ],
    [
      new Set(["meo", "<@575518526811537408>", "<@611533816774787102>"]),
      "https://media.discordapp.net/attachments/1409132849545871420/1499778199079489567/2384DC44-9DA1-4384-ABEE-A4E4B1B20DB9.jpg?ex=69fbf78b&is=69faa60b&hm=ada2abcc848bf7d973fd6d1ef496b79e989f7f49f3e69315fe589014df99598d&=&format=webp&width=860&height=856",
    ],
    [
      new Set(["mi", "<@208174648657969152>"]),
      "https://media.discordapp.net/attachments/1133629749672030248/1179353378850095155/Vietcombank_05d89b35-e04a-415f-bce6-6d71942fb6fc.jpg?ex=69f866ec&is=69f7156c&hm=6a2df6f8d4c61b57e3e4e29da88bcf3e6eeeebe33ea6032abe7341953972c469&=&format=webp&width=733&height=960",
    ],
    [
      new Set(["orn", "on", "<@593394674207555584>"]),
      "https://media.discordapp.net/attachments/1438873929728131082/1501476416850628668/image.png?ex=69fc3661&is=69fae4e1&hm=1401c4c6413be4321dc0b9fad498cdafa2dc406355d973d78a9e6e1234323a48&=&format=webp&quality=lossless&width=443&height=959",
    ],
    [
      new Set(["gia", "<@315750883826728961>"]),
      "https://cdn.discordapp.com/attachments/1435001187505275034/1515402370509570198/2c88d782-29b0-4e80-8865-9633e751082f.png?ex=6a2f88af&is=6a2e372f&hm=174e521e18c7edbcabd48feedc8004f61ab67571ad31efca28aabef1a3969c4e&",
    ],
  ];

export function normalizeQrQuery(choice: string): string {
  const cleaned = choice.trim().toLowerCase().replace(/đ/g, "d");
  const stripped = cleaned.normalize("NFD").replace(/\p{Mn}/gu, "");
  return stripped.replace(/<@!(\d+)>/g, "<@$1>");
}

export function resolveQrUrl(choice?: string | null): string | null {
  if (choice === undefined || choice === null || choice.trim() === "") {
    return DEFAULT_QR_URL;
  }

  const normalized = normalizeQrQuery(choice);
  const tokens = new Set(normalized.split(/\s+/).filter(Boolean));
  for (const [keywords, url] of QR_TARGETS) {
    if (keywords.has(normalized)) {
      return url;
    }
    for (const keyword of keywords) {
      if (tokens.has(keyword)) {
        return url;
      }
    }
  }
  return null;
}

export const qrCommand: CommandDefinition = {
  name: "qr",
  qualifiedName: "qr",
  category: "General",
  description: 'Lấy mã QR theo tên/người, ví dụ: "meo", "mi", hoặc "ỏn".',
  usage: "tqr [tên/mention]",
  async execute(ctx: CommandContext): Promise<void> {
    const choice = ctx.rawArgs ? ctx.rawArgs : null;
    const url = resolveQrUrl(choice);
    if (url !== null) {
      await ctx.reply(url);
      return;
    }
    await ctx.reply('Chỉ hỗ trợ QR của "meo", "mi", "già", "td", hoặc "ỏn".');
  },
};
