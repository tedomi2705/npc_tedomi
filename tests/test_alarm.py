import asyncio
import time
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import discord

from cogs.alarm import (
    Alarm,
    format_alarm_list_target,
    parse_alarm_duration,
)
from cogs.alarm.store import AlarmRecord, AlarmStore


class FakeAlarmRedis:
    def __init__(self, initial=None):
        self.data = dict(initial or {})
        self.closed = False
        self.fail_hgetall = False

    async def hgetall(self, key):
        if self.fail_hgetall:
            raise OSError("redis unreachable")
        return dict(self.data)

    async def hget(self, key, field):
        return self.data.get(str(field))

    async def hset(self, key, field, value):
        self.data[str(field)] = str(value)

    async def hdel(self, key, field):
        self.data.pop(str(field), None)

    async def hexists(self, key, field):
        return str(field) in self.data

    async def aclose(self):
        self.closed = True


class AlarmHelperTests(unittest.TestCase):
    def test_parse_alarm_duration_valid_and_invalid(self):
        self.assertEqual(parse_alarm_duration("3m"), 180)
        self.assertEqual(parse_alarm_duration("3h6m"), 3 * 3600 + 6 * 60)
        self.assertEqual(
            parse_alarm_duration("1d2h3m4s"),
            86400 + 7200 + 180 + 4,
        )

        for invalid in ("", "0s", "31d", "5w", "abc", "3m extra"):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    parse_alarm_duration(invalid)

    def test_format_alarm_list_target(self):
        self.assertEqual(
            format_alarm_list_target("ignored", "https://discord.com/channels/1/2/3"),
            "[nội dung](https://discord.com/channels/1/2/3)",
        )
        self.assertEqual(
            format_alarm_list_target("line1\n`code`"),
            "line1 'code'",
        )
        long_msg = "a" * 150
        formatted = format_alarm_list_target(long_msg)
        self.assertEqual(len(formatted), 120)
        self.assertTrue(formatted.endswith("..."))


class AlarmCogTests(unittest.IsolatedAsyncioTestCase):
    def _make_cog(self, initial=None):
        bot = MagicMock()
        bot.get_channel = MagicMock(return_value=None)
        bot.fetch_channel = AsyncMock()
        fake_redis = FakeAlarmRedis(initial)
        store = AlarmStore(redis_client=fake_redis, key="test:alarms")
        cog = Alarm(bot, store=store)
        return bot, fake_redis, cog

    async def test_on_ready_retries_load_after_redis_failure(self):
        record = AlarmRecord(
            alarm_id="a1",
            due_at=time.time() + 60,
            channel_id=10,
            author_id=20,
            message="uong nuoc",
        )
        _, fake_redis, cog = self._make_cog({"a1": record.to_json()})
        fake_redis.fail_hgetall = True

        await cog.on_ready()
        self.assertFalse(cog.alarms_loaded)
        self.assertEqual(cog.alarm_tasks, {})

        fake_redis.fail_hgetall = False
        await cog.on_ready()
        self.assertTrue(cog.alarms_loaded)
        self.assertIn("a1", cog.alarm_tasks)
        await cog.cog_unload()

    async def test_send_alarm_restricts_allowed_mentions_and_deletes_on_success(self):
        bot, fake_redis, cog = self._make_cog()
        record = AlarmRecord(
            alarm_id="a1",
            due_at=time.time() - 1,
            channel_id=10,
            author_id=20,
            message="@everyone ping",
        )
        fake_redis.data["a1"] = record.to_json()

        channel = MagicMock()
        channel.send = AsyncMock()
        bot.get_channel.return_value = channel

        await cog._send_alarm(record)

        channel.send.assert_awaited_once()
        args, kwargs = channel.send.call_args
        self.assertEqual(args[0], "<@20> nhắc nè: @everyone ping")
        allowed = kwargs["allowed_mentions"]
        self.assertIsInstance(allowed, discord.AllowedMentions)
        self.assertFalse(allowed.everyone)
        self.assertFalse(allowed.roles)
        self.assertEqual([u.id for u in allowed.users], [20])
        self.assertNotIn("a1", fake_redis.data)

    async def test_send_alarm_deletes_on_not_found(self):
        bot, fake_redis, cog = self._make_cog()
        record = AlarmRecord(
            alarm_id="a2",
            due_at=time.time() - 1,
            channel_id=10,
            author_id=20,
            message="missing channel",
        )
        fake_redis.data["a2"] = record.to_json()
        bot.fetch_channel.side_effect = discord.NotFound(
            MagicMock(status=404, reason="not found"), "unknown channel"
        )

        await cog._send_alarm(record)
        self.assertNotIn("a2", fake_redis.data)

    async def test_send_alarm_retries_and_preserves_record_on_persistent_http_error(self):
        bot, fake_redis, cog = self._make_cog()
        record = AlarmRecord(
            alarm_id="a3",
            due_at=time.time() - 1,
            channel_id=10,
            author_id=20,
            message="transient fail",
        )
        fake_redis.data["a3"] = record.to_json()

        channel = MagicMock()
        channel.send = AsyncMock(
            side_effect=discord.HTTPException(
                MagicMock(status=503, reason="unavailable"), "server error"
            )
        )
        bot.get_channel.return_value = channel

        with patch("cogs.alarm.asyncio.sleep", new=AsyncMock()):
            await cog._send_alarm(record)

        self.assertEqual(channel.send.await_count, 4)
        self.assertIn("a3", fake_redis.data)

    async def test_unset_alarm_checks_owner_and_cleans_corrupt_payload(self):
        record = AlarmRecord(
            alarm_id="own1",
            due_at=time.time() + 60,
            channel_id=10,
            author_id=100,
            message="mine",
        )
        _, fake_redis, cog = self._make_cog(
            {"own1": record.to_json(), "bad1": "{not-json"}
        )

        other_ctx = MagicMock(author=SimpleNamespace(id=200), reply=AsyncMock())
        await cog._unset_alarm(other_ctx, "own1")
        other_ctx.reply.assert_awaited_once_with(
            "Bạn chỉ có thể huỷ alarm của chính bạn.", mention_author=False
        )
        self.assertIn("own1", fake_redis.data)

        owner_ctx = MagicMock(author=SimpleNamespace(id=100), reply=AsyncMock())
        cog._schedule_alarm(record)
        task = cog.alarm_tasks["own1"]
        await cog._unset_alarm(owner_ctx, "own1")
        owner_ctx.reply.assert_awaited_once_with(
            "Đã huỷ alarm `own1`.", mention_author=False
        )
        self.assertNotIn("own1", fake_redis.data)
        await asyncio.sleep(0)
        self.assertTrue(task.cancelled())

        await cog._unset_alarm(owner_ctx, "bad1")
        self.assertNotIn("bad1", fake_redis.data)
        await cog.cog_unload()

    async def test_cog_unload_cancels_pending_tasks(self):
        record = AlarmRecord(
            alarm_id="p1",
            due_at=time.time() + 60,
            channel_id=10,
            author_id=20,
            message="pending",
        )
        _, _, cog = self._make_cog()
        cog._schedule_alarm(record)
        task = cog.alarm_tasks["p1"]

        await cog.cog_unload()
        await asyncio.sleep(0)
        self.assertTrue(task.cancelled())
        self.assertEqual(cog.alarm_tasks, {})


if __name__ == "__main__":
    unittest.main()
