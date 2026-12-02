import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from discord.ext import commands

import main


class FakeWriter:
    def __init__(self):
        self.buffer = bytearray()
        self.closed = False
        self.wait_closed_called = False

    def write(self, data: bytes) -> None:
        self.buffer.extend(data)

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True

    async def wait_closed(self) -> None:
        self.wait_closed_called = True


class NPCBotHealthcheckTests(unittest.IsolatedAsyncioTestCase):
    async def test_healthcheck_returns_200_when_ready(self):
        bot = main.NPCBot()
        bot.is_ready = MagicMock(return_value=True)
        bot.is_closed = MagicMock(return_value=False)

        reader = MagicMock()
        reader.read = AsyncMock(return_value=b"GET /health HTTP/1.1\r\n\r\n")
        writer = FakeWriter()

        await bot.handle_healthcheck(reader, writer)

        response = bytes(writer.buffer)
        self.assertIn(b"HTTP/1.1 200 OK", response)
        self.assertTrue(response.endswith(b"\r\n\r\nok\n"))
        self.assertTrue(writer.closed)
        self.assertTrue(writer.wait_closed_called)

    async def test_healthcheck_returns_503_when_unready(self):
        bot = main.NPCBot()
        bot.is_ready = MagicMock(return_value=False)
        bot.is_closed = MagicMock(return_value=False)

        reader = MagicMock()
        reader.read = AsyncMock(return_value=b"GET /health HTTP/1.1\r\n\r\n")
        writer = FakeWriter()

        await bot.handle_healthcheck(reader, writer)

        response = bytes(writer.buffer)
        self.assertIn(b"HTTP/1.1 503 Service Unavailable", response)
        self.assertTrue(response.endswith(b"\r\n\r\nnot ready\n"))
        self.assertTrue(writer.closed)
        self.assertTrue(writer.wait_closed_called)

    async def test_healthcheck_times_out_cleanly_when_reader_stalls(self):
        bot = main.NPCBot()

        async def stalled_read(_n: int):
            await asyncio.sleep(5)
            return b""

        reader = MagicMock()
        reader.read = stalled_read
        writer = FakeWriter()

        with patch.object(main, "HEALTH_READ_TIMEOUT_SECONDS", 0.01):
            await bot.handle_healthcheck(reader, writer)

        self.assertEqual(bytes(writer.buffer), b"")
        self.assertTrue(writer.closed)
        self.assertTrue(writer.wait_closed_called)


class NPCBotCommandErrorTests(unittest.IsolatedAsyncioTestCase):
    def _make_ctx(self, command_name: str = "join"):
        ctx = MagicMock()
        ctx.command = SimpleNamespace(qualified_name=command_name)
        ctx.reply = AsyncMock()
        return ctx

    async def test_ignores_command_not_found(self):
        bot = main.NPCBot()
        ctx = self._make_ctx()
        await bot.on_command_error(ctx, commands.CommandNotFound())
        ctx.reply.assert_not_awaited()

    async def test_replies_on_no_private_message(self):
        bot = main.NPCBot()
        ctx = self._make_ctx()
        await bot.on_command_error(ctx, commands.NoPrivateMessage())
        ctx.reply.assert_awaited_once_with(
            "Lệnh này chỉ dùng được trong server.", mention_author=False
        )

    async def test_replies_on_missing_required_argument(self):
        bot = main.NPCBot()
        ctx = self._make_ctx("calc")
        param = commands.Parameter("expression", commands.Parameter.KEYWORD_ONLY)
        await bot.on_command_error(ctx, commands.MissingRequiredArgument(param))
        ctx.reply.assert_awaited_once_with(
            "Thiếu tham số `expression`. Dùng `thelp calc` để xem cú pháp.",
            mention_author=False,
        )

    async def test_replies_on_channel_not_found(self):
        bot = main.NPCBot()
        ctx = self._make_ctx("join")
        await bot.on_command_error(ctx, commands.ChannelNotFound("general"))
        ctx.reply.assert_awaited_once_with(
            "Không tìm thấy kênh voice đó.", mention_author=False
        )


if __name__ == "__main__":
    unittest.main()
