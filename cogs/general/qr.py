import re
import unicodedata
from typing import Optional

from discord.ext import commands


DEFAULT_QR_URL = (
    "https://media.discordapp.net/attachments/1397095003976761364/1518569526927691866/"
    "6EF5B40C-E105-4F9B-9AB3-AEF171005249.png"
    "?ex=6a3a6594&is=6a391414&hm=68461a80acba17061f85feb8b46774887af892fb8f1cd9979c803b0813340a9f"
    "&=&format=webp&quality=lossless&width=640&height=960"
)

QR_TARGETS: tuple[tuple[frozenset[str], str], ...] = (
    (
        frozenset({"td", "duong", "<@466503036316155915>"}),
        "https://media.discordapp.net/attachments/1435001187505275033/1542102703348650024/IMG_9339.png?ex=6a90028f&is=6a8eb10f&hm=ba24742bcedeaad6fdb02849a125d6e329249cd3bf86458836bfecccfc9637aa&=&format=webp&quality=lossless&width=474&height=1024",
    ),
    (
        frozenset({"meo", "<@575518526811537408>", "<@611533816774787102>"}),
        "https://media.discordapp.net/attachments/1409132849545871420/1499778199079489567/2384DC44-9DA1-4384-ABEE-A4E4B1B20DB9.jpg?ex=69fbf78b&is=69faa60b&hm=ada2abcc848bf7d973fd6d1ef496b79e989f7f49f3e69315fe589014df99598d&=&format=webp&width=860&height=856",
    ),
    (
        frozenset({"mi", "<@208174648657969152>"}),
        "https://media.discordapp.net/attachments/1133629749672030248/1179353378850095155/Vietcombank_05d89b35-e04a-415f-bce6-6d71942fb6fc.jpg?ex=69f866ec&is=69f7156c&hm=6a2df6f8d4c61b57e3e4e29da88bcf3e6eeeebe33ea6032abe7341953972c469&=&format=webp&width=733&height=960",
    ),
    (
        frozenset({"orn", "on", "<@593394674207555584>"}),
        "https://media.discordapp.net/attachments/1438873929728131082/1501476416850628668/image.png?ex=69fc3661&is=69fae4e1&hm=1401c4c6413be4321dc0b9fad498cdafa2dc406355d973d78a9e6e1234323a48&=&format=webp&quality=lossless&width=443&height=959",
    ),
    (
        frozenset({"gia", "<@315750883826728961>"}),
        "https://cdn.discordapp.com/attachments/1435001187505275034/1515402370509570198/2c88d782-29b0-4e80-8865-9633e751082f.png?ex=6a2f88af&is=6a2e372f&hm=174e521e18c7edbcabd48feedc8004f61ab67571ad31efca28aabef1a3969c4e&",
    ),
)


def normalize_qr_query(choice: str) -> str:
    cleaned = choice.strip().lower().replace("đ", "d")
    decomposed = unicodedata.normalize("NFD", cleaned)
    stripped = "".join(
        character
        for character in decomposed
        if unicodedata.category(character) != "Mn"
    )
    return re.sub(r"<@!(\d+)>", r"<@\1>", stripped)


def resolve_qr_url(choice: Optional[str]) -> Optional[str]:
    if choice is None:
        return DEFAULT_QR_URL

    normalized = normalize_qr_query(choice)
    tokens = set(normalized.split())
    for keywords, url in QR_TARGETS:
        if normalized in keywords or any(keyword in tokens for keyword in keywords):
            return url
    return None


class QrCommand:
    @commands.command()
    async def qr(
        self,
        ctx,
        *,
        choice: Optional[str] = commands.parameter(
            default=None,
            description='Tên/người cần lấy QR, ví dụ: "meo", "mi", hoặc "ỏn".',
        ),
    ):
        url = resolve_qr_url(choice)
        if url is not None:
            await ctx.reply(url, mention_author=False)
            return

        await ctx.reply(
            'Chỉ hỗ trợ QR của "meo", "mi", "già", "td", hoặc "ỏn".',
            mention_author=False,
        )
