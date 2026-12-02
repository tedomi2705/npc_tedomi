import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import aiohttp
import discord
from discord.errors import ConnectionClosed
from discord.gateway import DiscordVoiceWebSocket
from discord.voice_state import ConnectionFlowState

from cogs.voice import Voice
from cogs.voice.client import (
    ResumableVoiceClient,
    ResumableVoiceConnectionState,
)
from cogs.voice.store import VoiceChannelStore


def make_connection_closed(code: int, reason: str = "") -> ConnectionClosed:
    ws = MagicMock()
    ws.close_code = code
    return ConnectionClosed(ws, shard_id=None, code=code)


def make_fake_ws(*, seq_ack: int = 42, events=None, hook=None):
    ws = MagicMock()
    ws.seq_ack = seq_ack
    ws.secret_key = None
    ws._keep_alive = MagicMock()
    ws._keep_alive.stop = MagicMock()
    ws.close = AsyncMock()
    ws._hook = hook

    event_list = list(events or [])

    async def poll_event():
        if not event_list:
            raise asyncio.CancelledError()
        item = event_list.pop(0)
        if isinstance(item, BaseException):
            raise item
        if callable(item):
            res = item(ws)
            if asyncio.iscoroutine(res):
                await res
            return
        if isinstance(item, dict):
            active_hook = getattr(ws, "_hook", None)
            if active_hook is not None:
                await active_hook(ws, item)

    ws.poll_event = AsyncMock(side_effect=poll_event)
    return ws


class DummyBot:
    def __init__(self):
        self.user = SimpleNamespace(id=111)
        self.voice_clients = []
        self._closed = False
        self._ready = True
        self._guilds = {}
        self._channels = {}
        self._fetch_channel = AsyncMock()
        self.change_presence = AsyncMock()

    def is_closed(self):
        return self._closed

    def is_ready(self):
        return self._ready

    async def wait_until_ready(self):
        return None

    def get_guild(self, guild_id: int):
        return self._guilds.get(guild_id)

    def get_channel(self, channel_id: int):
        return self._channels.get(channel_id)

    async def fetch_channel(self, channel_id: int):
        return await self._fetch_channel(channel_id)


class ResumableVoiceConnectionStateTests(unittest.IsolatedAsyncioTestCase):
    def _build_state(self):
        client = MagicMock()
        client.is_closed.return_value = False
        client._connection = MagicMock()
        client._connection.loop = asyncio.get_running_loop()
        client._connection.user = SimpleNamespace(id=111)

        guild = MagicMock()
        guild.id = 999
        guild.me = SimpleNamespace(voice=SimpleNamespace(self_deaf=False, self_mute=False))

        channel = MagicMock()
        channel.id = 888
        channel.guild = guild

        vc = MagicMock(spec=ResumableVoiceClient)
        vc.client = client
        vc.channel = channel
        vc.guild = guild
        vc.user = client._connection.user
        vc.supported_modes = ("aead_xchacha20_poly1305_rtpsize",)
        vc.stop = MagicMock()
        vc.cleanup = MagicMock()

        state = ResumableVoiceConnectionState(vc, resume_timeout=1.0)
        self.addCleanup(state._socket_reader.stop)

        state.endpoint = "c-hkg01-test.discord.media:2087"
        state.token = "voice-token"
        state.session_id = "voice-session"
        state.server_id = 999
        state.ip = "1.2.3.4"
        state.port = 12345
        state.secret_key = [1, 2, 3, 4]
        state.socket = MagicMock()
        state.socket.fileno.return_value = 10
        state._state = ConnectionFlowState.connected
        return state

    async def _run_in_place_resume_test(self, close_code: int):
        state = self._build_state()
        old_ws = make_fake_ws(
            seq_ack=77,
            events=[make_connection_closed(close_code)],
        )
        state.ws = old_ws

        async def finish_resume(ws):
            await ws._hook(ws, {"op": DiscordVoiceWebSocket.RESUMED, "d": None})

        new_ws = make_fake_ws(
            seq_ack=77,
            events=[finish_resume, asyncio.CancelledError()],
        )

        async def fake_from_state(conn_state, *, resume=False, hook=None, seq_ack=-1):
            new_ws._hook = hook
            return new_ws

        state.disconnect = AsyncMock()
        state._voice_disconnect = AsyncMock()

        with (
            patch("cogs.voice.client.asyncio.sleep", new=AsyncMock()),
            patch.object(
                DiscordVoiceWebSocket,
                "from_connection_state",
                side_effect=fake_from_state,
            ) as mock_from_state,
        ):
            await state._poll_voice_ws(reconnect=True)

        state.disconnect.assert_not_awaited()
        state._voice_disconnect.assert_not_awaited()
        mock_from_state.assert_awaited_once()
        _, kwargs = mock_from_state.call_args
        self.assertTrue(kwargs["resume"])
        self.assertEqual(kwargs["seq_ack"], 77)
        old_ws._keep_alive.stop.assert_called_once()
        old_ws.close.assert_awaited_once_with(code=1000)
        self.assertEqual(new_ws.secret_key, [1, 2, 3, 4])
        self.assertIs(state.ws, new_ws)
        self.assertIs(state.state, ConnectionFlowState.connected)

    async def test_in_place_resume_on_1001_without_leaving(self):
        await self._run_in_place_resume_test(1001)

    async def test_in_place_resume_on_1006_without_leaving(self):
        await self._run_in_place_resume_test(1006)

    async def test_in_place_resume_retries_once_after_timeout(self):
        state = self._build_state()
        old_ws = make_fake_ws(seq_ack=55, events=[make_connection_closed(1006)])
        state.ws = old_ws

        failed_ws = make_fake_ws(seq_ack=55, events=[asyncio.TimeoutError()])

        async def finish_resume(ws):
            await ws._hook(ws, {"op": DiscordVoiceWebSocket.RESUMED, "d": None})

        good_ws = make_fake_ws(
            seq_ack=55,
            events=[finish_resume, asyncio.CancelledError()],
        )

        created = [failed_ws, good_ws]

        async def fake_from_state(conn_state, *, resume=False, hook=None, seq_ack=-1):
            ws = created.pop(0)
            ws._hook = hook
            return ws

        state.disconnect = AsyncMock()

        with (
            patch("cogs.voice.client.asyncio.sleep", new=AsyncMock()),
            patch.object(
                DiscordVoiceWebSocket,
                "from_connection_state",
                side_effect=fake_from_state,
            ) as mock_from_state,
        ):
            await state._poll_voice_ws(reconnect=True)

        self.assertEqual(mock_from_state.await_count, 2)
        state.disconnect.assert_not_awaited()
        failed_ws.close.assert_awaited_once_with(code=1000)
        self.assertIs(state.ws, good_ws)
        self.assertEqual(good_ws.secret_key, [1, 2, 3, 4])
        self.assertIs(state.state, ConnectionFlowState.connected)

    async def test_terminal_4006_during_resume_falls_back_immediately(self):
        state = self._build_state()
        old_ws = make_fake_ws(seq_ack=12, events=[make_connection_closed(1006)])
        state.ws = old_ws

        rejected_ws = make_fake_ws(
            seq_ack=12,
            events=[make_connection_closed(4006)],
        )

        async def fake_from_state(conn_state, *, resume=False, hook=None, seq_ack=-1):
            rejected_ws._hook = hook
            return rejected_ws

        async def fake_connect(**kwargs):
            state.ws = make_fake_ws(events=[asyncio.CancelledError()])
            state._state = ConnectionFlowState.connected

        state.disconnect = AsyncMock()
        state._connect = AsyncMock(side_effect=fake_connect)

        with (
            patch("cogs.voice.client.asyncio.sleep", new=AsyncMock()),
            patch.object(
                DiscordVoiceWebSocket,
                "from_connection_state",
                side_effect=fake_from_state,
            ) as mock_from_state,
        ):
            await state._poll_voice_ws(reconnect=True)

        self.assertEqual(mock_from_state.await_count, 1)
        state.disconnect.assert_awaited_once_with(cleanup=False)
        state._connect.assert_awaited_once()
        self.assertFalse(state._connect.call_args.kwargs["resume"])

    async def test_fallback_reconnect_survives_transient_connect_errors(self):
        state = self._build_state()
        old_ws = make_fake_ws(seq_ack=12, events=[make_connection_closed(4009)])
        state.ws = old_ws

        calls = 0

        async def flaky_connect(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise asyncio.TimeoutError()
            if calls == 2:
                raise aiohttp.ClientError("transient")
            state.ws = make_fake_ws(events=[asyncio.CancelledError()])
            state._state = ConnectionFlowState.connected

        state.disconnect = AsyncMock()
        state._connect = AsyncMock(side_effect=flaky_connect)

        with patch("cogs.voice.client.asyncio.sleep", new=AsyncMock()):
            await state._poll_voice_ws(reconnect=True)

        self.assertEqual(state._connect.await_count, 3)
        self.assertEqual(state.disconnect.await_count, 3)
        self.assertIs(state.state, ConnectionFlowState.connected)

    async def test_voice_state_update_tracks_external_disconnect(self):
        state = self._build_state()
        state.disconnect = AsyncMock()

        state._expecting_disconnect = True
        await state.voice_state_update({"channel_id": None, "session_id": "abc"})
        self.assertFalse(state._externally_disconnected)
        self.assertFalse(state._expecting_disconnect)
        state.disconnect.assert_not_awaited()

        await state.voice_state_update({"channel_id": None, "session_id": "abc"})
        self.assertTrue(state._externally_disconnected)
        state.disconnect.assert_awaited_once()

        await state.voice_state_update({"channel_id": "888", "session_id": "def"})
        self.assertFalse(state._externally_disconnected)

    async def test_poll_voice_ws_disconnects_on_4021_ratelimit(self):
        state = self._build_state()
        state.ws = make_fake_ws(events=[make_connection_closed(4021)])
        state.disconnect = AsyncMock()

        await state._poll_voice_ws(reconnect=True)
        state.disconnect.assert_awaited_once()

    async def test_poll_voice_ws_handles_4014_forced_disconnect(self):
        state = self._build_state()
        state.ws = make_fake_ws(events=[make_connection_closed(4014)])
        state.disconnect = AsyncMock()
        state._potential_reconnect = AsyncMock(return_value=False)

        await state._poll_voice_ws(reconnect=True)
        state._potential_reconnect.assert_awaited_once()
        state.disconnect.assert_awaited_once()


class FakeRedis:
    def __init__(self, initial=None):
        self.data = dict(initial or {})
        self.closed = False

    async def ping(self):
        return True

    async def hgetall(self, key):
        return dict(self.data)

    async def hset(self, key, field, value):
        self.data[str(field)] = str(value)

    async def hdel(self, key, field):
        self.data.pop(str(field), None)

    async def aclose(self):
        self.closed = True


class VoiceCogTests(unittest.IsolatedAsyncioTestCase):
    def _make_cog(self, initial_redis=None):
        bot = DummyBot()
        fake_redis = FakeRedis(initial_redis)
        store = VoiceChannelStore(redis_client=fake_redis, key="test:voice")
        cog = Voice(bot, store=store)
        return bot, fake_redis, cog

    async def test_join_channel_uses_resumable_vc_and_persists_only_on_success(self):
        bot, fake_redis, cog = self._make_cog()
        await cog.initialize()

        guild = MagicMock()
        guild.id = 100
        guild.voice_client = None

        channel = MagicMock(spec=discord.VoiceChannel)
        channel.id = 200
        channel.name = "General"
        channel.guild = guild
        bot._guilds[100] = guild
        bot._channels[200] = channel

        channel.connect = AsyncMock(side_effect=asyncio.TimeoutError())
        with self.assertRaises(asyncio.TimeoutError):
            await cog.join_channel(100, channel)

        self.assertNotIn(100, cog.voice_channels)
        self.assertEqual(fake_redis.data, {})

        mock_vc = MagicMock()
        mock_vc.guild = guild
        mock_vc.channel = channel
        mock_vc.is_connected.return_value = True
        channel.connect = AsyncMock(return_value=mock_vc)

        vc = await cog.join_channel(100, channel)
        self.assertIs(vc, mock_vc)
        channel.connect.assert_awaited_once_with(
            reconnect=True, cls=ResumableVoiceClient
        )
        self.assertEqual(cog.voice_channels[100], 200)
        self.assertEqual(fake_redis.data["100"], "200")
        bot.change_presence.assert_awaited_once()
        await cog.cog_unload()

    async def test_leave_guild_disconnects_moved_vc_and_clears_leaving_guilds_on_error(self):
        bot, fake_redis, cog = self._make_cog({"100": "200"})
        await cog.initialize()

        guild = MagicMock()
        guild.id = 100
        moved_channel = MagicMock(spec=discord.VoiceChannel)
        moved_channel.id = 300
        moved_channel.guild = guild

        vc = MagicMock()
        vc.guild = guild
        vc.channel = moved_channel
        vc.disconnect = AsyncMock(side_effect=RuntimeError("boom"))
        guild.voice_client = vc
        bot._guilds[100] = guild
        bot.voice_clients.append(vc)

        with self.assertRaises(RuntimeError):
            await cog.leave_guild(100)

        vc.disconnect.assert_awaited_once_with(force=True)
        self.assertNotIn(100, cog.leaving_guilds)
        self.assertNotIn(100, cog.voice_channels)
        self.assertEqual(fake_redis.data, {})
        await cog.cog_unload()

    async def test_resolve_voice_channel_preserves_redis_on_transient_errors(self):
        bot, _, cog = self._make_cog()
        await cog.initialize()

        # Guild missing or unavailable -> keep entry
        channel, missing = await cog._resolve_voice_channel(100, 200)
        self.assertIsNone(channel)
        self.assertFalse(missing)

        guild = MagicMock()
        guild.id = 100
        guild.unavailable = False
        guild.get_channel.return_value = None
        bot._guilds[100] = guild

        # Transient HTTPException -> keep entry
        bot._fetch_channel.side_effect = discord.HTTPException(
            MagicMock(status=500, reason="err"), "server error"
        )
        channel, missing = await cog._resolve_voice_channel(100, 200)
        self.assertIsNone(channel)
        self.assertFalse(missing)

        # NotFound -> delete entry
        bot._fetch_channel.side_effect = discord.NotFound(
            MagicMock(status=404, reason="not found"), "unknown channel"
        )
        channel, missing = await cog._resolve_voice_channel(100, 200)
        self.assertIsNone(channel)
        self.assertTrue(missing)
        await cog.cog_unload()

    async def test_on_voice_state_update_schedules_and_cancels_fallback_reconnect(self):
        bot, _, cog = self._make_cog({"100": "200"})
        await cog.initialize()

        guild = MagicMock()
        guild.id = 100
        channel = MagicMock(spec=discord.VoiceChannel)
        channel.id = 200
        channel.guild = guild

        member = MagicMock()
        member.id = bot.user.id
        member.guild = guild

        before = SimpleNamespace(channel=channel)
        after_none = SimpleNamespace(channel=None)
        after_joined = SimpleNamespace(channel=channel)

        with patch("cogs.voice.VOICE_RECONNECT_GRACE_SECONDS", 60):
            await cog.on_voice_state_update(member, before, after_none)
            self.assertIn(100, cog._reconnect_tasks)
            task = cog._reconnect_tasks[100]
            self.assertFalse(task.done())

            await cog.on_voice_state_update(member, after_none, after_joined)
            self.assertNotIn(100, cog._reconnect_tasks)
            await asyncio.sleep(0)
            self.assertTrue(task.cancelled())

        await cog.cog_unload()

    async def test_store_load_all_skips_invalid_entries(self):
        fake_redis = FakeRedis({"123": "456", "bad": "789", "999": "oops"})
        store = VoiceChannelStore(redis_client=fake_redis, key="test:voice")
        loaded = await store.load_all()
        self.assertEqual(loaded, {123: 456})

    async def test_connect_channel_accepts_resolved_channel_not_in_cache(self):
        bot, _, cog = self._make_cog()
        await cog.initialize()

        guild = MagicMock()
        guild.id = 100
        guild.voice_client = None

        channel = MagicMock(spec=discord.VoiceChannel)
        channel.id = 200
        channel.name = "FetchedChannel"
        channel.guild = guild

        mock_vc = MagicMock()
        channel.connect = AsyncMock(return_value=mock_vc)

        vc = await cog.connect_channel(channel)
        self.assertIs(vc, mock_vc)
        channel.connect.assert_awaited_once_with(
            reconnect=True, cls=ResumableVoiceClient
        )
        await cog.cog_unload()

    async def test_join_channel_holds_guild_lock_during_store_update(self):
        bot, fake_redis, cog = self._make_cog()
        await cog.initialize()

        guild = MagicMock()
        guild.id = 100
        guild.voice_client = None

        channel = MagicMock(spec=discord.VoiceChannel)
        channel.id = 200
        channel.name = "General"
        channel.guild = guild

        mock_vc = MagicMock()
        channel.connect = AsyncMock(return_value=mock_vc)

        lock_held_during_set = False
        original_set_channel = cog.store.set_channel

        async def wrapped_set_channel(guild_id: int, channel_id: int) -> None:
            nonlocal lock_held_during_set
            lock_held_during_set = cog._get_lock(guild_id).locked()
            await original_set_channel(guild_id, channel_id)

        cog.store.set_channel = wrapped_set_channel
        await cog.join_channel(100, channel)

        self.assertTrue(lock_held_during_set)
        self.assertFalse(cog._get_lock(100).locked())
        self.assertEqual(fake_redis.data["100"], "200")
        await cog.cog_unload()


if __name__ == "__main__":
    unittest.main()
