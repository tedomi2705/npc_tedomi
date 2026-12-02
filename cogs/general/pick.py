import random

import discord
from discord.ext import commands


PICK_ALIAS_ROOTS = ("pick", "wahlen", "waehlen", "wybierz", "choisir", "elegir")
PICK_ALIASES = [
    *(f"{root}:" for root in PICK_ALIAS_ROOTS),
    *PICK_ALIAS_ROOTS[1:],
]


class PickCommand:
    @commands.command(aliases=PICK_ALIASES)
    async def pick(
        self,
        ctx,
        *,
        choices: str = commands.parameter(
            description="Danh sách lựa chọn, phân tách bằng dấu phẩy."
        ),
    ):
        options = [choice.strip() for choice in choices.split(",") if choice.strip()]
        if not options:
            await ctx.reply(
                "Vui lòng cung cấp ít nhất một lựa chọn, phân tách bằng dấu phẩy.",
                mention_author=False,
            )
            return

        selected = random.choice(options)
        await ctx.reply(
            f"Tôi chọn: {selected}",
            mention_author=False,
            allowed_mentions=discord.AllowedMentions.none(),
        )
