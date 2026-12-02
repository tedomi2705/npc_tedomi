from discord.ext import commands

from .calc import CalcCommand
from .daily import DailyCommand
from .liet import LietCommand
from .pick import PickCommand
from .qr import QrCommand
from .random import RandomCommand
from .roll import RollCommand
from .zypage import ZypageCommand


class General(
    CalcCommand,
    DailyCommand,
    PickCommand,
    QrCommand,
    RandomCommand,
    RollCommand,
    ZypageCommand,
    LietCommand,
    commands.Cog,
):
    def __init__(self, bot: commands.Bot):
        self.bot = bot


async def setup(bot: commands.Bot) -> None:
    await bot.add_cog(General(bot))
