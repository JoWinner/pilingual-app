"""Desktop connection to the authenticated, quota-enforcing media relay."""

import asyncio
import json
from time import perf_counter_ns
from urllib.parse import urlsplit

from websockets.exceptions import WebSocketException

from call_audio import CallAudio, EchoCancellation
from realtime_call import AudioLag, interpret
from realtime_translation import FRAME_BYTES, FixedDestination, TranslationError, TranslationEvent


def valid_endpoint(value):
    address = urlsplit(value)
    return (address.path == "/v1/media" and not (address.username or address.password or address.query
            or address.fragment) and (address.scheme == "wss" and address.hostname or
            address.scheme == "ws" and address.hostname in {"127.0.0.1", "::1", "localhost"}))


class RelayAccessError(TranslationError):
    pass


class _RelayLeg:
    def __init__(self, relay, index):
        self._relay = relay
        self._prefix = bytes([index])
        self.queue = asyncio.Queue(maxsize=8)

    async def send(self, pcm):
        if len(pcm) != FRAME_BYTES:
            raise ValueError("Invalid PCM frame size.")
        await self._relay.send(self._prefix + pcm)

    async def events(self):
        while True:
            yield await self.queue.get()


class RelayClient:
    def __init__(self, endpoint, token, local_language, caller_language, voice_id="standard"):
        if not valid_endpoint(endpoint):
            raise ValueError("The media relay must use a secure /v1/media WebSocket.")
        self._endpoint = endpoint
        self._token = token
        self._settings = {"localLanguage": local_language, "callerLanguage": caller_language, "voiceId": voice_id}
        self._socket = None
        self.legs = tuple(_RelayLeg(self, index) for index in (0, 1))

    async def __aenter__(self):
        try:
            self._socket = await FixedDestination(
                self._endpoint, additional_headers={"Authorization": f"Bearer {self._token}"},
                open_timeout=20, close_timeout=1, compression=None, max_queue=8)
            await self.send(json.dumps(self._settings))
            message = await asyncio.wait_for(self._socket.recv(), 65)
            if not isinstance(message, str) or self._control(message).get("type") != "ready":
                raise TranslationError("The Pilingual media relay did not become ready.")
        except BaseException as error:
            await self.__aexit__(None, None, None)
            if isinstance(error, (OSError, WebSocketException)):
                raise TranslationError("Could not connect to the Pilingual media relay.") from None
            raise
        return self

    async def __aexit__(self, *_):
        if self._socket is not None:
            await self._socket.close()
            self._socket = None

    @staticmethod
    def _control(raw):
        try:
            event = json.loads(raw)
        except (UnicodeError, ValueError):
            raise TranslationError("The Pilingual media relay returned an invalid event.") from None
        if not isinstance(event, dict):
            raise TranslationError("The Pilingual media relay returned an invalid event.")
        if event.get("type") == "error":
            messages = {
                "live_limit_reached": "Your available live translation minutes have been used.",
                "device_revoked": "This PC is no longer authorized for live translation.",
                "realtime_inactive": "Your realtime subscription is inactive.",
                "voice_not_found": "The selected custom voice is unavailable.",
                "clone_unavailable": "The selected custom voice is unavailable.",
            }
            message = messages.get(event.get("code"))
            if message:
                raise RelayAccessError(message)
            raise TranslationError("The Pilingual media relay stopped.")
        return event

    async def send(self, payload):
        if self._socket is None:
            raise TranslationError("The Pilingual media relay is unavailable.")
        try:
            await self._socket.send(payload)
        except WebSocketException:
            raise TranslationError("The Pilingual media relay stopped accepting audio.") from None

    async def receive(self):
        try:
            async for raw in self._socket:
                if isinstance(raw, bytes):
                    if len(raw) < 3 or len(raw) % 2 != 1 or raw[0] > 1:
                        raise TranslationError("The Pilingual media relay returned invalid audio.")
                    route, event = raw[0], TranslationEvent("audio", raw[1:])
                else:
                    control = self._control(raw)
                    if (control.get("type") not in ("caption", "source") or type(control.get("route")) is not int
                            or control["route"] not in (0, 1) or not isinstance(control.get("text"), str)):
                        raise TranslationError("The Pilingual media relay returned an invalid caption.")
                    kind = "translation" if control["type"] == "caption" else "source"
                    route, event = control["route"], TranslationEvent(kind, control["text"])
                try:
                    self.legs[route].queue.put_nowait(event)
                except asyncio.QueueFull:
                    raise AudioLag("Translated audio from the media relay fell behind.") from None
        except WebSocketException:
            raise TranslationError("The Pilingual media relay disconnected.") from None
        raise TranslationError("The Pilingual media relay closed.")


async def run_relay_call(routes, endpoint, token, local_language, caller_language, *, voice_id="standard",
                         stopped=None, mic_allowed=lambda _: True, status=print, observe=lambda *_: None):
    def stopping():
        return stopped is not None and stopped.is_set()

    with CallAudio(routes) as audio:
        echo = EchoCancellation(audio.reference)
        failures = 0

        def local(frame):
            pcm, audio.headphone_gain = echo.process(frame)
            return pcm if mic_allowed(frame.at_ns / 1_000_000_000) else bytes(len(pcm))

        while audio.active and not stopping():
            started = perf_counter_ns()
            try:
                async with RelayClient(endpoint, token, local_language, caller_language, voice_id) as client:
                    audio.microphone.clear()
                    audio.caller.clear()
                    jobs = [
                        asyncio.create_task(client.receive()),
                        asyncio.create_task(interpret(
                            audio.microphone, audio.to_caller, client.legs[0], process_capture=local,
                            observe=lambda *event: observe("To caller", *event),
                        )),
                        asyncio.create_task(interpret(
                            audio.caller, audio.headphones, client.legs[1],
                            observe=lambda *event: observe("You hear", *event),
                        )),
                    ]
                    try:
                        status("READY. Both directions are streaming through the media relay.")
                        while audio.active and not stopping():
                            done, _ = await asyncio.wait(jobs, timeout=.05, return_when=asyncio.FIRST_COMPLETED)
                            for job in done:
                                job.result()
                            if done:
                                raise TranslationError("The media relay stopped sending audio.")
                    finally:
                        audio.to_caller.reset()
                        audio.headphones.reset()
                        for job in jobs:
                            job.cancel()
                        await asyncio.gather(*jobs, return_exceptions=True)
            except RelayAccessError:
                raise
            except (AudioLag, TimeoutError, TranslationError) as error:
                if stopping():
                    return
                failures = 1 if perf_counter_ns() - started > 20_000_000_000 else failures + 1
                if failures >= 3:
                    raise TranslationError("Live translation lost its connection. Check the internet and try again.") from error
                status("Reconnecting live translation…")
                for _ in range(failures * 5):
                    if stopping():
                        return
                    await asyncio.sleep(.1)
        if not stopping():
            raise TranslationError("A Windows call audio stream stopped unexpectedly.")
