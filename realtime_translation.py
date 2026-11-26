"""One continuously streaming OpenAI translation session."""

import asyncio
import base64
import binascii
import json
import re
from dataclasses import dataclass

from websockets.asyncio.client import connect
from websockets.exceptions import WebSocketException


RATE = 24_000
FRAME_MS = 200
FRAME_BYTES = RATE * FRAME_MS // 1000 * 2
ENDPOINT = "wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate"
TARGETS = frozenset({"es", "pt", "fr", "ja", "ru", "zh", "de", "ko", "hi", "id", "vi", "it", "en"})


class TranslationError(RuntimeError):
    pass


class PcmPacer:
    def __init__(self, rate):
        self._bytes_per_second = rate * 2
        self._block = rate * 80 // 1000 * 2
        self._next = 0.0

    async def write(self, pcm, sink):
        clock = asyncio.get_running_loop()
        self._next = max(self._next, clock.time() - .08)
        for offset in range(0, len(pcm), self._block):
            duration = self._next - clock.time()
            if duration > 0:
                await asyncio.sleep(duration)
            chunk = pcm[offset:offset + self._block]
            await sink(chunk)
            self._next += len(chunk) / self._bytes_per_second


class TranslatedClauses:
    """OpenAI's target transcript is append-only, but may split a word or number."""

    def __init__(self):
        self.pending = ""

    def append(self, text: str) -> list[str]:
        self.pending += text
        clauses = []
        start = 0
        for match in re.finditer(r"[.!?。！？;；,，、]+", self.pending):
            end = match.end()
            punctuation = match.group()
            if punctuation in {".", ","} and match.start() and self.pending[match.start() - 1].isdigit():
                if end == len(self.pending) or self.pending[end].isdigit():
                    continue
            if punctuation.endswith(".") and end < len(self.pending) and self.pending[end].isalpha():
                continue
            sentence = self.pending[start:end].strip()
            if punctuation in {",", "，", "、"} and len(sentence) < 18:
                continue
            if sentence:
                clauses.append(sentence)
            start = end
        self.pending = self.pending[start:]
        if len(self.pending) > 512:
            boundary = max(self.pending.rfind(" ", 0, 400), self.pending.rfind("，", 0, 400) + 1)
            if boundary <= 0:
                raise TranslationError("Translation text did not contain a usable speech boundary.")
            clauses.append(self.pending[:boundary].strip())
            self.pending = self.pending[boundary:]
        return clauses


async def synthesize_captions(voice, inbox):
    clauses = TranslatedClauses()
    while True:
        hold = None
        if clauses.pending.strip():
            hold = .95 if re.search(r"\d[.,]$", clauses.pending) else .55
        try:
            text = await asyncio.wait_for(inbox.get(), hold)
        except TimeoutError:
            await voice.say(clauses.pending.strip())
            clauses.pending = ""
        else:
            if text is None:
                if clauses.pending.strip():
                    await voice.say(clauses.pending.strip())
                await voice.end_input()
                return
            for clause in clauses.append(text):
                await voice.say(clause)


class FixedDestination(connect):
    """Keep audio and credentials on the configured WebSocket origin."""

    def process_redirect(self, error):
        return error


@dataclass(frozen=True)
class TranslationEvent:
    kind: str
    value: bytes | str
    elapsed_ms: int | None = None


class TranslationSession:
    def __init__(self, credential: str, target: str, *, source_transcript: bool = False,
                 endpoint: str = ENDPOINT, timeout: float = 25):
        if target not in TARGETS:
            raise ValueError(f"Unsupported realtime translation target: {target}")
        self._credential = credential
        self._endpoint = endpoint
        self._timeout = timeout
        self._audio = {"output": {"language": target}}
        if source_transcript:
            self._audio["input"] = {"transcription": {"model": "gpt-realtime-whisper"}}
        self._socket = None
        self._ending = False
        self._closed = False

    async def __aenter__(self):
        try:
            self._socket = await FixedDestination(
                self._endpoint, additional_headers={"Authorization": f"Bearer {self._credential}"},
                open_timeout=self._timeout, close_timeout=1, compression=None, max_queue=8,
            )
            async with asyncio.timeout(self._timeout):
                await self._write({"type": "session.update", "session": {"audio": self._audio}})
                while (await self._read())["type"] != "session.updated":
                    pass
        except BaseException as error:
            await self.__aexit__(None, None, None)
            if isinstance(error, (OSError, WebSocketException)):
                raise TranslationError("Could not start the realtime translation session.") from None
            raise
        return self

    async def __aexit__(self, *_):
        if self._socket is not None:
            await self._socket.close()
            self._socket = None

    async def _write(self, event: dict):
        if self._socket is None:
            raise TranslationError("The translation session is unavailable.")
        try:
            await asyncio.wait_for(self._socket.send(json.dumps(event)), self._timeout)
        except (WebSocketException, TimeoutError):
            raise TranslationError("Could not send audio to the translation session.") from None

    async def _read(self) -> dict:
        if self._socket is None:
            raise TranslationError("The translation session is unavailable.")
        try:
            message = json.loads(await self._socket.recv())
        except (WebSocketException, UnicodeError, ValueError):
            raise TranslationError("The translation connection returned an invalid response or closed.") from None
        if not isinstance(message, dict) or not isinstance(message.get("type"), str):
            raise TranslationError("The translation service returned an invalid event.")
        if message["type"] == "error":
            raise TranslationError("The translation service rejected the request.")
        return message

    async def send(self, pcm: bytes):
        if len(pcm) != FRAME_BYTES:
            raise ValueError(f"Translation requires {FRAME_MS} ms of mono 24 kHz PCM16 per frame.")
        if self._ending:
            raise TranslationError("The translation session is closing.")
        await self._write({"type": "session.input_audio_buffer.append",
                           "audio": base64.b64encode(pcm).decode("ascii")})

    async def events(self):
        """Consume from one reader per session. Late events belong to that session."""
        while not self._closed:
            message = await self._read()
            kind = message["type"]
            delta = message.get("delta")
            stamp = message.get("elapsed_ms")
            stamp = stamp if type(stamp) is int else None
            if kind == "session.closed":
                self._closed = True
            elif kind == "session.output_audio.delta":
                try:
                    pcm = base64.b64decode(delta, validate=True)
                    if not pcm or len(pcm) % 2:
                        raise ValueError
                except (ValueError, TypeError, binascii.Error):
                    raise TranslationError("The translation service returned invalid PCM.") from None
                yield TranslationEvent("audio", pcm, stamp)
            elif kind == "session.output_transcript.delta" and isinstance(delta, str):
                yield TranslationEvent("translation", delta, stamp)
            elif kind == "session.input_transcript.delta" and isinstance(delta, str):
                yield TranslationEvent("source", delta, stamp)

    async def end_input(self):
        if not self._ending and not self._closed:
            self._ending = True
            await self._write({"type": "session.close"})

    async def finish(self):
        """Drain a closing session when no other coroutine is reading it."""
        await self.end_input()
        async with asyncio.timeout(self._timeout):
            async for _ in self.events():
                pass
