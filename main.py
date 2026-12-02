import asyncio
import contextlib
import logging
import os
from typing import Optional

from dotenv import load_dotenv
import redis.asyncio as redis

import discord
from discord.ext import commands

HEALTH_HOST = os.getenv("HEALTH_HOST", "0.0.0.0")
HEALTH_PORT = int(os.getenv("HEALTH_PORT", "8080"))
HEALTH_UNREADY_EXIT_SECONDS = int(os.getenv("HEALTH_UNREADY_EXIT_SECONDS", "300"))
HEALTH_READ_TIMEOUT_SECONDS = float(os.getenv("HEALTH_READ_TIMEOUT_SECONDS", "2.0"))
LOG_LEVEL = getattr(logging, os.getenv("LOG_LEVEL", "INFO").upper(), logging.INFO)
logger = logging.getLogger("discord")

intents = discord.Intents.default()
intents.message_content = True


class NPCBot(commands.Bot):
    def __init__(self):
        super().__init__(
            command_prefix=("t", "T"),
            case_insensitive=True,
            strip_after_prefix=True,
            intents=intents,
        )
        self.health_server = None
        self.health_watchdog_task = None
        self.redis: Optional[redis.Redis] = None

    async def setup_hook(self):
        redis_url = os.getenv("REDIS_URL")
        if not redis_url:
            raise RuntimeError("REDIS_URL environment variable is required")

        self.redis = redis.Redis.from_url(redis_url, decode_responses=True)
        await self.redis.ping()

        await self.load_extension("cogs.alarm")
        await self.load_extension("cogs.general")
        await self.load_extension("cogs.voice")
        self.health_server = await asyncio.start_server(
            self.handle_healthcheck, HEALTH_HOST, HEALTH_PORT
        )
        self.health_watchdog_task = asyncio.create_task(self.watch_health())
        logger.info("Healthcheck listening on %s:%s", HEALTH_HOST, HEALTH_PORT)

    async def close(self):
        if (
            self.health_watchdog_task
            and self.health_watchdog_task is not asyncio.current_task()
        ):
            self.health_watchdog_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.health_watchdog_task
        if self.health_server:
            self.health_server.close()
            await self.health_server.wait_closed()

        for voice_client in list(self.voice_clients):
            try:
                await voice_client.disconnect(force=True)
            except Exception:
                logger.exception("Error disconnecting voice client during shutdown")

        try:
            await super().close()
        finally:
            if self.redis is not None:
                await self.redis.aclose()
                self.redis = None

    async def watch_health(self):
        loop = asyncio.get_running_loop()
        unready_since = loop.time()

        while not self.is_closed():
            if self.is_ready():
                unready_since = loop.time()
            elif loop.time() - unready_since >= HEALTH_UNREADY_EXIT_SECONDS:
                logger.error(
                    "Bot has been unready for %ss; exiting for supervisor restart",
                    HEALTH_UNREADY_EXIT_SECONDS,
                )
                await self.close()
                return

            await asyncio.sleep(10)

    async def handle_healthcheck(self, reader, writer):
        try:
            await asyncio.wait_for(
                reader.read(1024), timeout=HEALTH_READ_TIMEOUT_SECONDS
            )
            healthy = self.is_ready() and not self.is_closed()
            status = "200 OK" if healthy else "503 Service Unavailable"
            body = b"ok\n" if healthy else b"not ready\n"
            writer.write(
                b"HTTP/1.1 "
                + status.encode("ascii")
                + b"\r\nContent-Type: text/plain\r\nContent-Length: "
                + str(len(body)).encode("ascii")
                + b"\r\nConnection: close\r\n\r\n"
                + body
            )
            await writer.drain()
        except (asyncio.TimeoutError, ConnectionError, OSError):
            pass
        finally:
            writer.close()
            with contextlib.suppress(ConnectionError, OSError):
                await writer.wait_closed()

    async def on_command_error(
        self, ctx: commands.Context, error: commands.CommandError
    ) -> None:
        if isinstance(error, commands.CommandNotFound):
            return
        if isinstance(error, commands.NoPrivateMessage):
            await ctx.reply("Lệnh này chỉ dùng được trong server.", mention_author=False)
            return
        if isinstance(error, commands.MissingRequiredArgument):
            await ctx.reply(
                f"Thiếu tham số `{error.param.name}`. Dùng `thelp {ctx.command.qualified_name}` để xem cú pháp.",
                mention_author=False,
            )
            return
        if isinstance(error, commands.ChannelNotFound):
            await ctx.reply("Không tìm thấy kênh voice đó.", mention_author=False)
            return
        if isinstance(error, commands.BadArgument):
            await ctx.reply(
                f"Tham số không hợp lệ. Dùng `thelp {ctx.command.qualified_name}` để xem cú pháp.",
                mention_author=False,
            )
            return
        logger.exception("Unhandled error in command %s", ctx.command, exc_info=error)


def main() -> None:
    load_dotenv()
    token = os.getenv("TOKEN")
    if not token:
        raise RuntimeError("TOKEN environment variable is required")

    bot = NPCBot()
    bot.run(token, log_level=LOG_LEVEL)


# Use uv to run this bot:
#   uv run main.py
if __name__ == "__main__":
    main()
