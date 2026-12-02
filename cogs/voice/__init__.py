import asyncio
import logging
import os
from typing import Dict, Optional, Tuple, Union

import discord
from discord.ext import commands

from .client import ResumableVoiceClient
from .join import JoinCommand, VoiceTargetChannel
from .leave import LeaveCommand
from .store import VoiceChannelStore

logger = logging.getLogger("discord.tedomi.voice")

VOICE_RECONNECT_GRACE_SECONDS = int(os.getenv("VOICE_RECONNECT_GRACE_SECONDS", "15"))
VOICE_RECONCILE_SECONDS = int(os.getenv("VOICE_RECONCILE_SECONDS", "120"))


class Voice(JoinCommand, LeaveCommand, commands.Cog):
    """Manages persistent voice channel connections and recovery."""

    def __init__(self, bot: commands.Bot, *, store: Optional[VoiceChannelStore] = None) -> None:
        self.bot = bot
        self.store = store if store is not None else VoiceChannelStore()
        self.voice_channels: Dict[int, int] = {}
        self.leaving_guilds: set[int] = set()
        self._locks: Dict[int, asyncio.Lock] = {}
        self._reconnect_tasks: Dict[int, asyncio.Task] = {}
        self._reconcile_task: Optional[asyncio.Task] = None

    async def initialize(self) -> None:
        await self.store.ping()
        self.voice_channels = await self.store.load_all()

    async def cog_unload(self) -> None:
        if self._reconcile_task and not self._reconcile_task.done():
            self._reconcile_task.cancel()
        for task in list(self._reconnect_tasks.values()):
            if not task.done():
                task.cancel()
        self._reconnect_tasks.clear()
        await self.store.close()

    def _get_lock(self, guild_id: int) -> asyncio.Lock:
        lock = self._locks.get(guild_id)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[guild_id] = lock
        return lock

    def _get_voice_client(self, guild_id: int) -> Optional[discord.VoiceClient]:
        guild = self.bot.get_guild(guild_id)
        if guild is not None and guild.voice_client is not None:
            return guild.voice_client

        for vc in self.bot.voice_clients:
            vc_guild = getattr(vc, "guild", None)
            if vc_guild is not None and vc_guild.id == guild_id:
                return vc

            channel = getattr(vc, "channel", None)
            ch_guild = getattr(channel, "guild", None)
            if ch_guild is not None and ch_guild.id == guild_id:
                return vc

        return None

    def _cancel_reconnect(self, guild_id: int) -> None:
        task = self._reconnect_tasks.pop(guild_id, None)
        if task and task is not asyncio.current_task() and not task.done():
            task.cancel()

    def _schedule_reconnect(self, guild_id: int, channel_id: int) -> None:
        if guild_id in self.leaving_guilds or self.bot.is_closed():
            return
        task = self._reconnect_tasks.get(guild_id)
        if task and not task.done():
            return
        self._reconnect_tasks[guild_id] = asyncio.create_task(
            self._reconnect_after_grace(guild_id, channel_id)
        )

    def _ensure_reconcile_loop(self) -> None:
        if self.voice_channels and (self._reconcile_task is None or self._reconcile_task.done()):
            self._reconcile_task = asyncio.create_task(self._reconcile_loop())

    async def _resolve_voice_channel(
        self,
        guild_id: int,
        channel_id: int,
    ) -> Tuple[Optional[VoiceTargetChannel], bool]:
        """Resolve a saved voice/stage channel; return (channel, permanently_missing)."""
        guild = self.bot.get_guild(guild_id)
        if guild is None or getattr(guild, "unavailable", False):
            return None, False

        channel = guild.get_channel(channel_id)
        if isinstance(channel, (discord.VoiceChannel, discord.StageChannel)):
            return channel, False
        if channel is not None:
            return None, True

        try:
            fetched = await self.bot.fetch_channel(channel_id)
        except (discord.NotFound, discord.Forbidden):
            return None, True
        except (discord.HTTPException, OSError) as exc:
            logger.warning(
                "Transient error resolving voice channel %s in guild %s: %s",
                channel_id,
                guild_id,
                exc,
            )
            return None, False

        if isinstance(fetched, (discord.VoiceChannel, discord.StageChannel)):
            return fetched, False
        return None, True

    async def _connect_channel_locked(
        self,
        channel: VoiceTargetChannel,
        *,
        restart_stale: bool = False,
    ) -> discord.VoiceClient:
        guild_id = channel.guild.id
        vc = self._get_voice_client(guild_id)
        if vc is not None:
            current_channel = getattr(vc, "channel", None)
            if vc.is_connected():
                if current_channel is not None and current_channel.id == channel.id:
                    self._cancel_reconnect(guild_id)
                    return vc

                logger.info(
                    "Moving voice connection in guild %s to channel %s",
                    guild_id,
                    channel.id,
                )
                await vc.move_to(channel)
                self._cancel_reconnect(guild_id)
                return vc

            if not restart_stale and getattr(vc, "is_recovering", False):
                logger.info(
                    "Voice client for guild %s is recovering in-place; waiting before forcing a new handshake.",
                    guild_id,
                )
                self._schedule_reconnect(guild_id, channel.id)
                return vc

            try:
                await vc.disconnect(force=True)
            except Exception:
                logger.exception(
                    "Error disconnecting stale voice client for guild %s",
                    guild_id,
                )

        logger.info("Connecting to voice channel: %s (%s)", channel.name, channel.id)
        vc = await channel.connect(reconnect=True, cls=ResumableVoiceClient)
        self._cancel_reconnect(guild_id)
        return vc

    async def connect_channel(
        self,
        channel_or_id: Union[int, VoiceTargetChannel],
        *,
        restart_stale: bool = False,
    ) -> Optional[discord.VoiceClient]:
        if isinstance(channel_or_id, (discord.VoiceChannel, discord.StageChannel)):
            channel = channel_or_id
        else:
            resolved = self.bot.get_channel(channel_or_id)
            if not isinstance(resolved, (discord.VoiceChannel, discord.StageChannel)):
                logger.warning("Invalid voice channel %s", channel_or_id)
                return None
            channel = resolved

        async with self._get_lock(channel.guild.id):
            return await self._connect_channel_locked(
                channel, restart_stale=restart_stale
            )

    async def join_channel(
        self,
        guild_id: int,
        channel: VoiceTargetChannel,
    ) -> discord.VoiceClient:
        async with self._get_lock(guild_id):
            vc = await self._connect_channel_locked(channel)
            self.voice_channels[guild_id] = channel.id
            await self.store.set_channel(guild_id, channel.id)
            self._cancel_reconnect(guild_id)

        self._ensure_reconcile_loop()
        await self.update_presence()
        return vc

    async def leave_guild(self, guild_id: int) -> bool:
        async with self._get_lock(guild_id):
            vc = self._get_voice_client(guild_id)
            was_tracked = guild_id in self.voice_channels
            if not was_tracked and vc is None:
                return False

            self.leaving_guilds.add(guild_id)
            try:
                self._cancel_reconnect(guild_id)
                self.voice_channels.pop(guild_id, None)
                if was_tracked:
                    await self.store.delete_channel(guild_id)

                if vc is not None:
                    await vc.disconnect(force=True)
            finally:
                self.leaving_guilds.discard(guild_id)

        if not self.voice_channels and self._reconcile_task and not self._reconcile_task.done():
            self._reconcile_task.cancel()
            self._reconcile_task = None

        await self.update_presence()
        return True

    async def update_presence(self) -> None:
        if self.bot.is_closed() or not self.bot.is_ready():
            return
        activity_name = f"Đang ảo discord tại {len(self.voice_channels)} room(s)"
        await self.bot.change_presence(
            activity=discord.Activity(
                type=discord.ActivityType.listening,
                name=activity_name,
            )
        )

    async def _reconcile_loop(self) -> None:
        await self.bot.wait_until_ready()

        while not self.bot.is_closed():
            if not self.voice_channels:
                await asyncio.sleep(5)
                continue

            if not self.bot.is_ready():
                await asyncio.sleep(5)
                continue

            try:
                removed_any = False
                for guild_id, channel_id in list(self.voice_channels.items()):
                    if guild_id in self.leaving_guilds:
                        continue

                    channel, permanently_missing = await self._resolve_voice_channel(
                        guild_id,
                        channel_id,
                    )
                    if channel is None:
                        if permanently_missing:
                            logger.warning(
                                "Voice channel %s no longer exists or is inaccessible; removing saved entry for guild %s",
                                channel_id,
                                guild_id,
                            )
                            self.voice_channels.pop(guild_id, None)
                            await self.store.delete_channel(guild_id)
                            removed_any = True
                        continue

                    vc = self._get_voice_client(guild_id)
                    if vc is None or not vc.is_connected():
                        try:
                            await self.connect_channel(channel)
                        except Exception:
                            logger.exception(
                                "Failed reconciling voice connection for guild %s (channel %s)",
                                guild_id,
                                channel_id,
                            )

                if removed_any:
                    await self.update_presence()

                await asyncio.sleep(VOICE_RECONCILE_SECONDS)
            except asyncio.CancelledError:
                break
            except Exception:
                logger.exception("Voice reconcile loop error")
                await asyncio.sleep(5)

    async def _reconnect_after_grace(self, guild_id: int, channel_id: int) -> None:
        try:
            await asyncio.sleep(VOICE_RECONNECT_GRACE_SECONDS)
            if (
                self.bot.is_closed()
                or guild_id in self.leaving_guilds
                or self.voice_channels.get(guild_id) != channel_id
            ):
                return

            vc = self._get_voice_client(guild_id)
            if vc is not None and vc.is_connected():
                return

            logger.info(
                "Voice connection for guild %s did not recover after %ss; forcing fresh reconnect.",
                guild_id,
                VOICE_RECONNECT_GRACE_SECONDS,
            )
            await self.connect_channel(channel_id, restart_stale=True)
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.exception("Delayed voice reconnect failed for guild %s", guild_id)
        finally:
            task = self._reconnect_tasks.get(guild_id)
            if task is asyncio.current_task():
                self._reconnect_tasks.pop(guild_id, None)

    @commands.Cog.listener()
    async def on_ready(self) -> None:
        await self.update_presence()
        self._ensure_reconcile_loop()

    @commands.Cog.listener()
    async def on_voice_state_update(
        self,
        member: discord.Member,
        before: discord.VoiceState,
        after: discord.VoiceState,
    ) -> None:
        if self.bot.user is None or member.id != self.bot.user.id:
            return

        guild_id = member.guild.id
        if after.channel is None:
            if guild_id in self.leaving_guilds or guild_id not in self.voice_channels:
                logger.info(
                    "Bot intentionally left voice in guild %s, no reconnect.",
                    guild_id,
                )
                return

            channel_id = self.voice_channels.get(guild_id)
            if channel_id:
                logger.info(
                    "Bot disconnected from voice in guild %s; scheduling fallback reconnect check in %ss.",
                    guild_id,
                    VOICE_RECONNECT_GRACE_SECONDS,
                )
                self._cancel_reconnect(guild_id)
                self._schedule_reconnect(guild_id, channel_id)
        else:
            self._cancel_reconnect(guild_id)


async def setup(bot: commands.Bot) -> None:
    store = VoiceChannelStore(redis_client=getattr(bot, "redis", None))
    cog = Voice(bot, store=store)
    await cog.initialize()
    await bot.add_cog(cog)
