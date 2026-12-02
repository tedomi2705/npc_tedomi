from __future__ import annotations

import asyncio
import logging
import re
import time
import uuid
from typing import Optional

import aiohttp
import discord
from discord.ext import commands

from .store import AlarmRecord, AlarmStore

MAX_ALARM_SECONDS = 30 * 24 * 60 * 60
MAX_ALARM_LIST_ITEMS = 20
MAX_ALARM_LIST_MESSAGE_LENGTH = 120
ALARM_SEND_RETRY_DELAYS = (5, 15, 30)

logger = logging.getLogger("discord.tedomi.alarm")


def format_alarm_list_target(message: str, message_link: Optional[str] = None) -> str:
    if message_link:
        return f"[nội dung]({message_link})"

    sanitized = message.replace("\n", " ").replace("`", "'")
    if len(sanitized) > MAX_ALARM_LIST_MESSAGE_LENGTH:
        sanitized = sanitized[: MAX_ALARM_LIST_MESSAGE_LENGTH - 3] + "..."
    return sanitized


def parse_alarm_duration(duration: str) -> int:
    multipliers = {
        "s": 1,
        "m": 60,
        "h": 60 * 60,
        "d": 24 * 60 * 60,
    }

    duration = duration.strip().lower()
    seconds = 0
    position = 0
    for match in re.finditer(r"(\d+)([smhd])", duration):
        if match.start() != position:
            raise ValueError("Thời gian không hợp lệ.")

        value = int(match.group(1))
        unit = match.group(2)
        seconds += value * multipliers[unit]
        position = match.end()

    if position != len(duration):
        raise ValueError("Thời gian không hợp lệ.")

    if seconds <= 0 or seconds > MAX_ALARM_SECONDS:
        raise ValueError("Thời gian không hợp lệ.")
    return seconds


class Alarm(commands.Cog):
    """Manages persistent reminder alarms."""

    def __init__(
        self, bot: commands.Bot, *, store: Optional[AlarmStore] = None
    ) -> None:
        self.bot = bot
        self.store = store if store is not None else AlarmStore()
        self.alarm_tasks: dict[str, asyncio.Task] = {}
        self.alarms_loaded = False

    async def cog_unload(self) -> None:
        for task in list(self.alarm_tasks.values()):
            if not task.done():
                task.cancel()
        self.alarm_tasks.clear()
        await self.store.close()

    async def _load_alarms(self) -> bool:
        try:
            records = await self.store.load_all()
        except Exception:
            logger.exception("Failed loading alarms from Redis")
            return False

        for record in records:
            if record.alarm_id in self.alarm_tasks:
                continue
            self._schedule_alarm(record)
        return True

    def _schedule_alarm(self, record: AlarmRecord) -> None:
        task = asyncio.create_task(self._send_alarm(record))
        self.alarm_tasks[record.alarm_id] = task

    async def _new_alarm_id(self) -> str:
        for _ in range(5):
            alarm_id = uuid.uuid4().hex[:8]
            if not await self.store.exists(alarm_id):
                return alarm_id
        return str(uuid.uuid4())

    async def _unset_alarm(
        self, ctx: commands.Context, alarm_id: Optional[str]
    ) -> None:
        alarm_id = (alarm_id or "").strip()
        if not alarm_id:
            await ctx.reply("Cú pháp: `talarm unset [id]`.", mention_author=False)
            return

        raw_alarm = await self.store.get_raw(alarm_id)
        if raw_alarm is None:
            await ctx.reply("Không tìm thấy alarm đó.", mention_author=False)
            return

        try:
            record = AlarmRecord.from_json(alarm_id, raw_alarm)
        except (ValueError, TypeError, KeyError):
            logger.warning("Deleting corrupt alarm payload during unset: %s", alarm_id)
            await self.store.delete(alarm_id)
            task = self.alarm_tasks.pop(alarm_id, None)
            if task and not task.done():
                task.cancel()
            await ctx.reply(
                f"Dữ liệu alarm `{alarm_id}` bị lỗi và đã được xoá.",
                mention_author=False,
            )
            return

        if record.author_id != ctx.author.id:
            await ctx.reply(
                "Bạn chỉ có thể huỷ alarm của chính bạn.", mention_author=False
            )
            return

        await self.store.delete(alarm_id)
        task = self.alarm_tasks.pop(alarm_id, None)
        if task and not task.done():
            task.cancel()

        await ctx.reply(f"Đã huỷ alarm `{alarm_id}`.", mention_author=False)

    async def _list_alarms(self, ctx: commands.Context) -> None:
        try:
            records = await self.store.load_all()
        except Exception:
            logger.exception("Failed listing alarms from Redis")
            await ctx.reply("Không đọc được danh sách alarm.", mention_author=False)
            return

        alarms = [
            record for record in records if record.author_id == ctx.author.id
        ]

        if not alarms:
            embed = discord.Embed(
                title="Alarm hiện tại của bạn",
                description="Bạn chưa có alarm nào.",
                color=discord.Color.blurple(),
            )
            await ctx.reply(embed=embed, mention_author=False)
            return

        alarms.sort(key=lambda record: record.due_at)
        lines = []
        for record in alarms[:MAX_ALARM_LIST_ITEMS]:
            target = format_alarm_list_target(record.message, record.message_link)
            lines.append(
                f"- `{record.alarm_id}` - <t:{int(record.due_at)}:R> - {target}"
            )

        if len(alarms) > MAX_ALARM_LIST_ITEMS:
            lines.append(
                f"- ... và {len(alarms) - MAX_ALARM_LIST_ITEMS} alarm khác."
            )

        embed = discord.Embed(
            title="Alarm hiện tại của bạn",
            description="\n".join(lines),
            color=discord.Color.blurple(),
        )
        await ctx.reply(embed=embed, mention_author=False)

    async def _send_alarm(self, record: AlarmRecord) -> None:
        try:
            await asyncio.sleep(max(0.0, record.due_at - time.time()))
            allowed_mentions = discord.AllowedMentions(
                everyone=False,
                roles=False,
                users=[discord.Object(id=record.author_id)],
            )
            attempts: tuple[Optional[int], ...] = (None, *ALARM_SEND_RETRY_DELAYS)

            for idx, retry_delay in enumerate(attempts):
                if retry_delay is not None:
                    await asyncio.sleep(retry_delay)

                try:
                    channel = self.bot.get_channel(record.channel_id)
                    if channel is None:
                        channel = await self.bot.fetch_channel(record.channel_id)

                    await channel.send(
                        f"<@{record.author_id}> nhắc nè: {record.message}",
                        allowed_mentions=allowed_mentions,
                    )
                except (discord.NotFound, discord.Forbidden) as exc:
                    logger.warning(
                        "Removing undeliverable alarm %s for channel %s: %s",
                        record.alarm_id,
                        record.channel_id,
                        exc,
                    )
                    await self.store.delete(record.alarm_id)
                    return
                except (discord.HTTPException, aiohttp.ClientError, OSError) as exc:
                    if idx + 1 < len(attempts):
                        logger.warning(
                            "Transient error sending alarm %s (attempt %d/%d): %s",
                            record.alarm_id,
                            idx + 1,
                            len(attempts),
                            exc,
                        )
                        continue
                    logger.error(
                        "Failed sending alarm %s after %d attempts; keeping in Redis: %s",
                        record.alarm_id,
                        len(attempts),
                        exc,
                    )
                    return
                else:
                    await self.store.delete(record.alarm_id)
                    return
        except asyncio.CancelledError:
            pass
        finally:
            task = self.alarm_tasks.get(record.alarm_id)
            if task is asyncio.current_task():
                self.alarm_tasks.pop(record.alarm_id, None)

    @commands.Cog.listener()
    async def on_ready(self) -> None:
        if self.alarms_loaded:
            return

        if await self._load_alarms():
            self.alarms_loaded = True

    @commands.group(name="alarm", invoke_without_command=True)
    async def alarm(
        self,
        ctx: commands.Context,
        duration: Optional[str] = commands.parameter(
            default=None,
            description="Thời lượng nhắc như 3m, 6h, 3h6m; hoặc list/unset.",
        ),
        *,
        message: Optional[str] = commands.parameter(
            default=None,
            description="Nội dung nhắc.",
        ),
    ) -> None:
        if duration is None:
            await ctx.reply(
                "Cú pháp: `talarm [thời gian] [nội dung]`, ví dụ `talarm 3m uống nước`."
                "\nXem alarm: `talarm list`."
                "\nHuỷ alarm: `talarm unset [id]`.",
                mention_author=False,
            )
            return

        if message is None or not message.strip():
            await ctx.reply(
                "Cú pháp: `talarm [thời gian] [nội dung]`, ví dụ `talarm 3m uống nước`.",
                mention_author=False,
            )
            return

        try:
            seconds = parse_alarm_duration(duration)
        except ValueError:
            await ctx.reply(
                "Thời gian hợp lệ: `s`, `m`, `h`, `d`. Ví dụ: `3m`, `6h`, `3h6m`. Tối đa 30 ngày.",
                mention_author=False,
            )
            return

        alarm_id = await self._new_alarm_id()
        due_at = time.time() + seconds
        record = AlarmRecord(
            alarm_id=alarm_id,
            due_at=due_at,
            channel_id=ctx.channel.id,
            author_id=ctx.author.id,
            message=message.strip(),
            message_link=getattr(ctx.message, "jump_url", None),
        )
        await self.store.save(record)
        self._schedule_alarm(record)
        await ctx.reply(
            f"Đã đặt nhắc sau <t:{int(due_at)}:R>. ID: `{alarm_id}`. Huỷ bằng `talarm unset {alarm_id}`.",
            mention_author=False,
        )

    @alarm.command(name="list")
    async def alarm_list(self, ctx: commands.Context) -> None:
        await self._list_alarms(ctx)

    @alarm.command(name="unset")
    async def alarm_unset(
        self,
        ctx: commands.Context,
        *,
        alarm_id: Optional[str] = commands.parameter(
            default=None,
            description="ID alarm cần huỷ.",
        ),
    ) -> None:
        await self._unset_alarm(ctx, alarm_id)


async def setup(bot: commands.Bot) -> None:
    store = AlarmStore(redis_client=getattr(bot, "redis", None))
    await bot.add_cog(Alarm(bot, store=store))
