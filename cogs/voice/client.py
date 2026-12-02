from __future__ import annotations

import asyncio
import logging
import os
import random
from typing import TYPE_CHECKING, Any, Optional

import aiohttp
import discord
from discord.backoff import ExponentialBackoff
from discord.errors import ConnectionClosed
from discord.gateway import DiscordVoiceWebSocket
from discord.utils import MISSING
from discord.voice_state import ConnectionFlowState, VoiceConnectionState

if TYPE_CHECKING:
    from discord.types.voice import GuildVoiceState as GuildVoiceStatePayload

_log = logging.getLogger("discord.tedomi.voice.client")

RESUMABLE_CLOSE_CODES = frozenset({1001, 1006, 4015})
TERMINAL_RESUME_CLOSE_CODES = frozenset({4004, 4006, 4009, 4011, 4014, 4016, 4021, 4022})
DEFAULT_RESUME_TIMEOUT = float(os.getenv("VOICE_RESUME_TIMEOUT_SECONDS", "10.0"))
MAX_RESUME_ATTEMPTS = 2
RESUME_RETRY_DELAYS = ((0.3, 1.0), (1.5, 3.0))


class ResumableVoiceConnectionState(VoiceConnectionState):
    """VoiceConnectionState that performs in-place Voice Gateway RESUME on transient drops."""

    def __init__(
        self,
        voice_client: ResumableVoiceClient,
        *,
        hook=None,
        resume_timeout: Optional[float] = None,
    ) -> None:
        super().__init__(voice_client, hook=hook)
        self.resume_timeout: float = (
            DEFAULT_RESUME_TIMEOUT if resume_timeout is None else resume_timeout
        )
        self._externally_disconnected: bool = False

    @property
    def is_recovering(self) -> bool:
        """Whether the voice state is actively trying to recover without leaving."""
        if self._externally_disconnected or self.is_connected():
            return False
        runner_active = self._runner is not None and not self._runner.done()
        connector_active = self._connector is not None and not self._connector.done()
        return runner_active or connector_active

    async def connect(
        self,
        *,
        reconnect: bool,
        timeout: float,
        self_deaf: bool,
        self_mute: bool,
        resume: bool,
        wait: bool = True,
    ) -> None:
        self._externally_disconnected = False
        await super().connect(
            reconnect=reconnect,
            timeout=timeout,
            self_deaf=self_deaf,
            self_mute=self_mute,
            resume=resume,
            wait=wait,
        )

    async def voice_state_update(self, data: GuildVoiceStatePayload) -> None:
        channel_id = data.get("channel_id")
        if channel_id is None and not self._expecting_disconnect:
            self._externally_disconnected = True
        elif channel_id is not None:
            self._externally_disconnected = False
        await super().voice_state_update(data)

    def _can_resume_ws(self) -> bool:
        if self._externally_disconnected:
            return False
        if not (self.endpoint and self.token and self.session_id):
            return False
        if self.server_id is None:
            return False
        if self.socket is MISSING:
            return False
        try:
            if self.socket.fileno() == -1:
                return False
        except OSError:
            return False
        if self.ip is MISSING or not self.ip:
            return False
        if self.secret_key is MISSING:
            return False
        return True

    async def _close_ws_quietly(
        self, ws: Optional[DiscordVoiceWebSocket], code: int = 1000
    ) -> None:
        if ws is None or ws is MISSING:
            return
        keep_alive = getattr(ws, "_keep_alive", None)
        if keep_alive is not None:
            try:
                keep_alive.stop()
            except Exception:
                pass
        try:
            await ws.close(code=code)
        except Exception:
            pass

    async def _resume_voice_ws_once(
        self, *, seq_ack: int, trigger_code: Optional[int]
    ) -> tuple[bool, Optional[int]]:
        original_hook = self.hook
        resumed_event = asyncio.Event()

        async def resume_hook(ws: DiscordVoiceWebSocket, msg: dict[str, Any]) -> None:
            if msg.get("op") == DiscordVoiceWebSocket.RESUMED:
                resumed_event.set()
            if original_hook is not None:
                await original_hook(ws, msg)

        new_ws: Optional[DiscordVoiceWebSocket] = None
        try:
            new_ws = await asyncio.wait_for(
                DiscordVoiceWebSocket.from_connection_state(
                    self,
                    resume=True,
                    hook=resume_hook,
                    seq_ack=seq_ack,
                ),
                timeout=self.resume_timeout,
            )
            self.ws = new_ws
            self.state = ConnectionFlowState.websocket_connected

            async def _wait_for_resumed() -> None:
                while not resumed_event.is_set():
                    await new_ws.poll_event()

            await asyncio.wait_for(_wait_for_resumed(), timeout=self.resume_timeout)
        except asyncio.CancelledError:
            await self._close_ws_quietly(new_ws)
            raise
        except ConnectionClosed as exc:
            _log.warning(
                "In-place voice resume closed in guild %s with code %s",
                getattr(self.guild, "id", None),
                exc.code,
            )
            await self._close_ws_quietly(new_ws)
            return False, exc.code
        except (asyncio.TimeoutError, aiohttp.ClientError, OSError) as exc:
            _log.warning(
                "In-place voice resume failed in guild %s: %s",
                getattr(self.guild, "id", None),
                exc,
            )
            await self._close_ws_quietly(new_ws)
            return False, None

        if self._externally_disconnected:
            await self._close_ws_quietly(new_ws)
            return False, 4014

        new_ws.secret_key = self.secret_key
        if original_hook is not None:
            new_ws._hook = original_hook
        elif "_hook" in new_ws.__dict__:
            del new_ws.__dict__["_hook"]

        self.state = ConnectionFlowState.connected
        _log.info(
            "Resumed voice WebSocket in guild %s without leaving channel (trigger=%s, seq_ack=%s)",
            getattr(self.guild, "id", None),
            trigger_code,
            seq_ack,
        )
        return True, None

    async def _attempt_in_place_resume(
        self, trigger_code: Optional[int], exc: BaseException
    ) -> tuple[bool, Optional[int]]:
        old_ws = self.ws
        seq_ack = old_ws.seq_ack if old_ws is not MISSING else -1
        await self._close_ws_quietly(old_ws, code=1000)

        if not self._can_resume_ws():
            return False, None

        self.state = ConnectionFlowState.websocket_connected
        _log.info(
            "Voice WebSocket dropped in guild %s (code=%s, err=%s); attempting in-place resume.",
            getattr(self.guild, "id", None),
            trigger_code,
            type(exc).__name__,
        )

        for attempt in range(MAX_RESUME_ATTEMPTS):
            low, high = RESUME_RETRY_DELAYS[attempt]
            await asyncio.sleep(random.uniform(low, high))

            if self._externally_disconnected or self.voice_client.client.is_closed():
                return False, 4014
            if not self._can_resume_ws():
                return False, None

            resumed, err_code = await self._resume_voice_ws_once(
                seq_ack=seq_ack,
                trigger_code=trigger_code,
            )
            if resumed:
                return True, None
            if err_code in TERMINAL_RESUME_CLOSE_CODES:
                return False, err_code

        return False, None

    async def _poll_voice_ws(self, reconnect: bool) -> None:
        backoff = ExponentialBackoff()
        while True:
            try:
                await self.ws.poll_event()
                continue
            except asyncio.CancelledError:
                return
            except (
                ConnectionClosed,
                asyncio.TimeoutError,
                aiohttp.ClientError,
                OSError,
            ) as exc:
                close_code = exc.code if isinstance(exc, ConnectionClosed) else None

                if close_code == 1000:
                    if not self._expecting_disconnect:
                        _log.info(
                            "Disconnecting from voice normally, close code %d.",
                            close_code,
                        )
                        await self.disconnect()
                    return

                if close_code in (4014, 4022):
                    if self._externally_disconnected or self._disconnected.is_set():
                        _log.info(
                            "Disconnected from voice by discord, close code %d.",
                            close_code,
                        )
                        if self.state is not ConnectionFlowState.disconnected:
                            await self.disconnect()
                        return

                    _log.info(
                        "Disconnected from voice by force (code %d)... potentially reconnecting.",
                        close_code,
                    )
                    if await self._potential_reconnect():
                        backoff = ExponentialBackoff()
                        continue

                    _log.info(
                        "Reconnect was unsuccessful, disconnecting from voice normally..."
                    )
                    if self.state is not ConnectionFlowState.disconnected:
                        await self.disconnect()
                    return

                if close_code == 4021:
                    _log.warning(
                        "We are being ratelimited while trying to connect to voice. Disconnecting..."
                    )
                    if self.state is not ConnectionFlowState.disconnected:
                        await self.disconnect()
                    return

                if not reconnect:
                    await self.disconnect()
                    raise

                if close_code in RESUMABLE_CLOSE_CODES or not isinstance(
                    exc, ConnectionClosed
                ):
                    resumed, fatal_code = await self._attempt_in_place_resume(
                        close_code, exc
                    )
                    if resumed:
                        backoff = ExponentialBackoff()
                        continue

                    if fatal_code == 4021:
                        _log.warning(
                            "Voice resume ratelimited (4021) in guild %s. Disconnecting...",
                            getattr(self.guild, "id", None),
                        )
                        if self.state is not ConnectionFlowState.disconnected:
                            await self.disconnect()
                        return

                    if fatal_code in (4014, 4022):
                        if self._externally_disconnected or self._disconnected.is_set():
                            if self.state is not ConnectionFlowState.disconnected:
                                await self.disconnect()
                            return
                        if await self._potential_reconnect():
                            backoff = ExponentialBackoff()
                            continue
                        if self.state is not ConnectionFlowState.disconnected:
                            await self.disconnect()
                        return

                while (
                    not self._externally_disconnected
                    and not self.voice_client.client.is_closed()
                ):
                    retry = backoff.delay()
                    _log.warning(
                        "Voice connection in guild %s could not resume (code=%s); full reconnect in %.2fs.",
                        getattr(self.guild, "id", None),
                        close_code,
                        retry,
                    )
                    try:
                        await asyncio.sleep(retry)
                    except asyncio.CancelledError:
                        return

                    if (
                        self._externally_disconnected
                        or self.voice_client.client.is_closed()
                    ):
                        return

                    await self.disconnect(cleanup=False)

                    try:
                        await self._connect(
                            reconnect=reconnect,
                            timeout=self.timeout,
                            self_deaf=(self.self_voice_state or self).self_deaf,
                            self_mute=(self.self_voice_state or self).self_mute,
                            resume=False,
                        )
                    except asyncio.CancelledError:
                        return
                    except (
                        asyncio.TimeoutError,
                        ConnectionClosed,
                        aiohttp.ClientError,
                        OSError,
                    ) as reconnect_exc:
                        _log.warning(
                            "Full voice reconnect failed in guild %s (%s); retrying...",
                            getattr(self.guild, "id", None),
                            reconnect_exc,
                        )
                        continue
                    else:
                        backoff = ExponentialBackoff()
                        break
                else:
                    return


class ResumableVoiceClient(discord.VoiceClient):
    """VoiceClient subclass using ResumableVoiceConnectionState."""

    def create_connection_state(self) -> ResumableVoiceConnectionState:
        return ResumableVoiceConnectionState(self)

    @property
    def is_recovering(self) -> bool:
        return self._connection.is_recovering
