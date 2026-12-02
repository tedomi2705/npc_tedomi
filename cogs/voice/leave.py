from discord.ext import commands


class LeaveCommand:
    @commands.command()
    @commands.guild_only()
    async def leave(self, ctx: commands.Context) -> None:
        left = await self.leave_guild(ctx.guild.id)
        if not left:
            await ctx.reply("Đang không ở trong room nào cả.", mention_author=False)
            return

        await ctx.reply("Đã rời room", mention_author=False)
