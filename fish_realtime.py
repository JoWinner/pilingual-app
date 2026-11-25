"""Incremental selected-voice synthesis using Fish Audio's MessagePack stream."""

import asyncio
import re

import msgpack
from websockets.exceptions import WebSocketException
from realtime_translation import FixedDestination


RATE = 24_000
ENDPOINT = "wss://api.fish.audio/v1/tts/live"
MODEL = "s2.1-pro"


class FishSpeechError(RuntimeError):
    pass


class FishSpeechSession:
    def __init__(self, key: str, reference_id: str, language: str, *,
                 endpoint: str = ENDPOINT, timeout: float = 5):
        if re.fullmatch(r"[A-Za-z0-9_-]{1,128}", reference_id) is None:
            raise ValueError("Invalid Fish Audio voice reference.")
        self._headers = {"Authorization": f"Bearer {key}", "model": MODEL}
        self._endpoint = endpoint
        self._timeout = timeout
        self._request = {"text": "", "reference_id": reference_id, "language": language,
                         "format": "pcm", "sample_rate": RATE, "latency": "balanced"}
        self._socket = None
        self._ending = False
        self._finished = False

    async def __aenter__(self):
        try:
            self._socket = await FixedDestination(self._endpoint, additional_headers=self._headers,
                                         open_timeout=self._timeout, close_timeout=1,
                                         compression=None, max_queue=8)
            await self._send({"event": "start", "request": self._request})
        except BaseException as error:
            await self.__aexit__(None, None, None)
            if isinstance(error, (OSError, WebSocketException)):
                raise FishSpeechError("Could not start the Fish Audio voice session.") from None
            raise
        return self

    async def __aexit__(self, *_):
        if self._socket is not None:
            await self._socket.close()
            self._socket = None

    async def _send(self, event: dict):
        if self._socket is None:
            raise FishSpeechError("The Fish Audio voice session is unavailable.")
        try:
            await asyncio.wait_for(self._socket.send(msgpack.packb(event)), self._timeout)
        except (WebSocketException, TimeoutError):
            raise FishSpeechError("Fish Audio stopped accepting voice input.") from None

    async def say(self, text: str):
        if self._ending or self._finished:
            raise FishSpeechError("The Fish Audio voice session is closing.")
        if text.strip():
            await self._send({"event": "text", "text": text})
            await self._send({"event": "flush"})

    async def end_input(self):
        if not self._ending and not self._finished:
            self._ending = True
            await self._send({"event": "stop"})

    async def audio(self):
        """Read all output from one consumer per voice session."""
        if self._socket is None:
            raise FishSpeechError("The Fish Audio voice session is unavailable.")
        remainder = b""
        while not self._finished:
            try:
                event = msgpack.unpackb(await self._socket.recv())
            except (WebSocketException, ValueError, TypeError):
                raise FishSpeechError("Fish Audio returned an invalid response or closed.") from None
            if not isinstance(event, dict):
                raise FishSpeechError("Fish Audio returned an invalid event.")
            if event.get("event") == "audio" and isinstance(event.get("audio"), bytes):
                pcm = remainder + event["audio"]
                length = len(pcm) - len(pcm) % 2
                remainder = pcm[length:]
                if length:
                    yield pcm[:length]
            elif event.get("event") == "finish":
                self._finished = True
                if event.get("reason") == "error" or remainder:
                    raise FishSpeechError("Fish Audio did not finish generating valid speech.")
            elif event.get("event") == "error":
                raise FishSpeechError("Fish Audio rejected the voice request.")
