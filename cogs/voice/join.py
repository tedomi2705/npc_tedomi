import asyncio
import logging
from typing import Optional, Union

import discord
from discord.ext import commands

logger = logging.getLogger("discord.tedomi.voice.join")

VoiceTargetChannel = Union[discord.VoiceChannel, discord.StageChannel]


class JoinCommand:
    @commands.command()
    @commands.guild_only()
    async def join(
        self,
        ctx: commands.Context,
        channel: Optional[VoiceTargetChannel] = commands.parameter(
            default=None,
            description="Kênh voice muốn bot tham gia; bỏ trống để dùng kênh hiện tại.",
        ),
    ) -> None:
        if channel is None:
            if ctx.author.voice and isinstance(
                ctx.author.voice.channel,
                (discord.VoiceChannel, discord.StageChannel),
            ):
                channel = ctx.author.voice.channel
            else:
                await ctx.reply(
                    "Bạn phải ở trong một kênh voice hoặc chỉ định một kênh.",
                    mention_author=False,
                )
                return

        me = ctx.guild.me
        if me is not None:
            perms = channel.permissions_for(me)
            if not perms.view_channel or not perms.connect:
                await ctx.reply(
                    f"Bot không có quyền xem hoặc kết nối vào {channel.mention}.",
                    mention_author=False,
                )
                return

            already_in_channel = (
                me.voice is not None
                and me.voice.channel is not None
                and me.voice.channel.id == channel.id
            )
            if (
                channel.user_limit
                and len(channel.members) >= channel.user_limit
                and not already_in_channel
                and not perms.move_members
                and not perms.administrator
            ):
                await ctx.reply(
                    f"Kênh {channel.mention} đã đầy.",
                    mention_author=False,
                )
                return

        try:
            await self.join_channel(ctx.guild.id, channel)
        except asyncio.TimeoutError:
            await ctx.reply(
                f"Hết thời gian kết nối vào {channel.mention}, vui lòng thử lại.",
                mention_author=False,
            )
            return
        except discord.DiscordException as exc:
            logger.warning("Failed joining channel %s in guild %s: %s", channel.id, ctx.guild.id, exc)
            await ctx.reply(
                f"Không thể vào {channel.mention}: {exc}",
                mention_author=False,
            )
            return
        except Exception:
            logger.exception("Unexpected error joining channel %s in guild %s", channel.id, ctx.guild.id)
            await ctx.reply(
                f"Đã xảy ra lỗi khi vào {channel.mention}.",
                mention_author=False,
            )
            return

        await ctx.reply(f"Đã vào {channel.mention}", mention_author=False)
