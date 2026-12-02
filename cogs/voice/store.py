import logging
import os
from typing import Optional

import redis.asyncio as redis

logger = logging.getLogger("discord.tedomi.voice.store")

VOICE_CHANNELS_KEY = os.getenv("VOICE_CHANNELS_REDIS_KEY", "npc:voice_channels")


class VoiceChannelStore:
    """Redis persistence wrapper for guild -> voice channel mappings."""

    def __init__(
        self,
        redis_client: Optional[redis.Redis] = None,
        *,
        key: Optional[str] = None,
    ) -> None:
        self.key = key or VOICE_CHANNELS_KEY
        self._owns_redis = redis_client is None
        if redis_client is not None:
            self.redis = redis_client
        else:
            redis_url = os.getenv("REDIS_URL")
            if not redis_url:
                raise RuntimeError("REDIS_URL environment variable is required")
            self.redis = redis.Redis.from_url(redis_url, decode_responses=True)

    async def ping(self) -> None:
        await self.redis.ping()

    async def load_all(self) -> dict[int, int]:
        channels: dict[int, int] = {}
        try:
            saved_channels = await self.redis.hgetall(self.key)
        except Exception:
            logger.exception("Failed loading voice channel DB from Redis")
            return channels

        for raw_guild_id, raw_channel_id in saved_channels.items():
            try:
                guild_id = int(raw_guild_id)
                channel_id = int(raw_channel_id)
            except (TypeError, ValueError):
                logger.warning(
                    "Skipping invalid voice channel mapping in Redis: %r -> %r",
                    raw_guild_id,
                    raw_channel_id,
                )
                continue
            channels[guild_id] = channel_id
        return channels

    async def set_channel(self, guild_id: int, channel_id: int) -> None:
        await self.redis.hset(self.key, str(guild_id), str(channel_id))

    async def delete_channel(self, guild_id: int) -> None:
        await self.redis.hdel(self.key, str(guild_id))

    async def close(self) -> None:
        if self._owns_redis:
            await self.redis.aclose()
