from __future__ import annotations

import json
import logging
import os
from dataclasses import dataclass
from typing import Optional

import redis.asyncio as redis

logger = logging.getLogger("discord.tedomi.alarm.store")

ALARMS_KEY = os.getenv("ALARMS_REDIS_KEY", "npc:alarms")


@dataclass(frozen=True)
class AlarmRecord:
    alarm_id: str
    due_at: float
    channel_id: int
    author_id: int
    message: str
    message_link: Optional[str] = None

    def to_json(self) -> str:
        return json.dumps(
            {
                "due_at": self.due_at,
                "channel_id": self.channel_id,
                "author_id": self.author_id,
                "message": self.message,
                "message_link": self.message_link,
            }
        )

    @classmethod
    def from_json(cls, alarm_id: str, raw: str) -> AlarmRecord:
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            raise ValueError("Alarm payload must be a JSON object")

        raw_link = payload.get("message_link")
        return cls(
            alarm_id=alarm_id,
            due_at=float(payload["due_at"]),
            channel_id=int(payload["channel_id"]),
            author_id=int(payload["author_id"]),
            message=str(payload["message"]),
            message_link=str(raw_link) if raw_link is not None else None,
        )


class AlarmStore:
    """Redis persistence wrapper for scheduled alarms."""

    def __init__(
        self,
        redis_client: Optional[redis.Redis] = None,
        *,
        key: Optional[str] = None,
    ) -> None:
        self.key = key or ALARMS_KEY
        self._owns_redis = redis_client is None
        if redis_client is not None:
            self.redis = redis_client
        else:
            redis_url = os.getenv("REDIS_URL")
            if not redis_url:
                raise RuntimeError("REDIS_URL environment variable is required")
            self.redis = redis.Redis.from_url(redis_url, decode_responses=True)

    async def load_all(self) -> list[AlarmRecord]:
        saved_alarms = await self.redis.hgetall(self.key)
        records: list[AlarmRecord] = []
        for alarm_id, raw_alarm in saved_alarms.items():
            try:
                record = AlarmRecord.from_json(alarm_id, raw_alarm)
            except (ValueError, TypeError, KeyError):
                logger.warning("Deleting invalid alarm payload: %s", alarm_id)
                await self.redis.hdel(self.key, alarm_id)
                continue
            records.append(record)
        return records

    async def get_raw(self, alarm_id: str) -> Optional[str]:
        return await self.redis.hget(self.key, alarm_id)

    async def save(self, record: AlarmRecord) -> None:
        await self.redis.hset(self.key, record.alarm_id, record.to_json())

    async def delete(self, alarm_id: str) -> None:
        await self.redis.hdel(self.key, alarm_id)

    async def exists(self, alarm_id: str) -> bool:
        return bool(await self.redis.hexists(self.key, alarm_id))

    async def close(self) -> None:
        if self._owns_redis:
            await self.redis.aclose()
