"""Server-owned translation streams with a shared company time limit."""

import argparse
import asyncio
import json
import logging
import os
import re
from contextlib import AsyncExitStack, suppress
from time import time
from urllib.parse import urlsplit
from uuid import uuid4

from httpx import AsyncClient, HTTPError
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from fish_realtime import FishSpeechError, FishSpeechSession
from realtime_translation import (
    FRAME_BYTES, FRAME_MS, RATE, PcmPacer, TranslationError, TranslationSession, synthesize_captions,
)


class RelayError(RuntimeError):
    def __init__(self, code, *, detail=None):
        super().__init__(code)
        self.detail = detail


def bearer_token(authorization):
    match = re.fullmatch(r"Bearer ([A-Za-z0-9_-]{32,128})", authorization)
    return match[1] if match else None


class RoutePacer:
    def __init__(self):
        self._next = 0.0

    def accept(self, now):
        # Normal network jitter can group several 200 ms frames together.
        # Permit at most one second of queued audio, never a sustained faster stream.
        if self._next - now > 4 * FRAME_MS / 1000 + 1e-6:
            return False
        self._next = max(now, self._next) + FRAME_MS / 1000
        return True


class RealtimeRelay:
    def __init__(self, openai_key, fish_key, lease, *, release=None, translation=TranslationSession,
                 synthesis=FishSpeechSession, source_transcript=False):
        self._openai_key = openai_key
        self._fish_key = fish_key
        self._lease = lease
        self._release = release
        self._translation = translation
        self._synthesis = synthesis
        self._source_transcript = source_transcript

    async def handle(self, socket, *, token=None):
        try:
            if token is None:
                if socket.request.path != "/v1/media":
                    raise RelayError("invalid_route")
                token = bearer_token(socket.request.headers.get("Authorization", ""))
            if token is None:
                raise RelayError("device_revoked")
            raw = await asyncio.wait_for(socket.recv(), 3)
            settings = json.loads(raw) if isinstance(raw, str) and len(raw) < 1024 else None
            fields = {"localLanguage", "callerLanguage", "voiceId"}
            if (not isinstance(settings, dict) or settings.keys() != fields or not all(
                    isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value)
                    for value in settings.values())):
                raise RelayError("invalid_request")
            call_id = uuid4().hex
            try:
                await self._call(socket, token, call_id, settings)
            finally:
                if self._release is not None:
                    with suppress(HTTPError, TimeoutError):
                        await asyncio.wait_for(self._release(token, call_id), 2)
        except ConnectionClosed:
            pass
        except (TimeoutError, ValueError, TranslationError, FishSpeechError, RelayError) as error:
            detail = str(error) if isinstance(error, (TranslationError, FishSpeechError, RelayError)) else "Invalid or timed out operation"
            logging.getLogger(__name__).warning("Realtime session stopped (%s): %s", type(error).__name__, detail)
            code = str(error) if isinstance(error, RelayError) else "realtime_unavailable"
            with suppress(ConnectionClosed):
                message = {"type": "error", "code": code}
                if isinstance(error, (TranslationError, FishSpeechError)):
                    message["reason"] = str(error)
                elif isinstance(error, RelayError) and error.detail:
                    message["reason"] = error.detail
                elif isinstance(error, TimeoutError):
                    message["reason"] = "A realtime operation timed out."
                await socket.send(json.dumps(message))
                await socket.close(code=1008, reason=code)

    async def _call(self, socket, token, call_id, settings):
        lease = await asyncio.wait_for(self._lease(token, call_id, 0, settings), 5)
        loop = asyncio.get_running_loop()
        expires = loop.time() + max(0, lease["expiresAt"] / 1000 - time())
        reference = lease["referenceId"]
        if reference is not None and not self._fish_key:
            raise RelayError("clone_unavailable")
        if (reference is None) != (settings["voiceId"] == "standard"):
            raise RelayError("clone_unavailable")

        async def renew():
            nonlocal expires
            sequence = 1
            while True:
                await asyncio.sleep(max(0, expires - loop.time() - 6))
                remaining = expires - loop.time()
                if remaining <= 0:
                    raise RelayError("lease_expired")
                try:
                    next_lease = await asyncio.wait_for(
                        self._lease(token, call_id, sequence, settings), min(remaining, 4))
                except RelayError as error:
                    if str(error) == "live_limit_reached":
                        await asyncio.sleep(max(0, expires - loop.time()))
                    raise
                if next_lease["referenceId"] != reference:
                    raise RelayError("voice_changed")
                expires = loop.time() + max(0, next_lease["expiresAt"] / 1000 - time())
                sequence += 1

        async def stream():
            options = {"source_transcript": True} if self._source_transcript else {}
            async with AsyncExitStack() as stack:
                outgoing = await stack.enter_async_context(
                    self._translation(self._openai_key, settings["callerLanguage"], **options))
                incoming = await stack.enter_async_context(
                    self._translation(self._openai_key, settings["localLanguage"], **options))
                voice = None
                if reference is not None:
                    voice = await stack.enter_async_context(
                        self._synthesis(self._fish_key, reference, settings["callerLanguage"]))
                await socket.send(json.dumps({"type": "ready"}))
                await self._stream(socket, (outgoing, incoming), voice, lambda: expires)

        await wait_for_first(stream(), renew())

    @staticmethod
    async def _stream(socket, directions, voice, deadline):
        pacers = [RoutePacer(), RoutePacer()]
        loop = asyncio.get_running_loop()
        audio_pacers = [PcmPacer(RATE), PcmPacer(RATE)]
        captions = asyncio.Queue(maxsize=8)

        def require_active():
            if loop.time() >= deadline():
                raise RelayError("lease_expired")

        async def source():
            async for message in socket:
                require_active()
                if not isinstance(message, bytes) or len(message) != FRAME_BYTES + 1 or message[0] > 1:
                    raise RelayError("invalid_audio_frame")
                index = message[0]
                now = loop.time()
                if not pacers[index].accept(now):
                    lead_ms = round((pacers[index]._next - now) * 1000)
                    raise RelayError("audio_out_of_pace", detail=f"Audio arrived {lead_ms} ms ahead of its clock.")
                await asyncio.wait_for(directions[index].send(message[1:]), .4)

        async def listen(index):
            async for event in directions[index].events():
                require_active()
                if event.kind == "audio" and (index != 0 or voice is None):
                    await audio_pacers[index].write(event.value, lambda pcm: submit(index, pcm))
                elif event.kind == "translation":
                    await socket.send(json.dumps({"type": "caption", "route": index, "text": event.value}))
                    if index == 0 and voice is not None:
                        await asyncio.wait_for(captions.put(event.value), .35)
                elif event.kind == "source":
                    await socket.send(json.dumps({"type": "source", "route": index, "text": event.value}))
            raise RelayError("translation_ended")

        async def submit(index, pcm):
            require_active()
            await socket.send(bytes([index]) + pcm)

        async def cloned_audio():
            async for pcm in voice.audio():
                await audio_pacers[0].write(pcm, lambda chunk: submit(0, chunk))
            raise RelayError("voice_ended")

        jobs = [source(), listen(0), listen(1)]
        if voice is not None:
            jobs.append(cloned_audio())
            jobs.append(synthesize_captions(voice, captions))
        await wait_for_first(*jobs)


async def wait_for_first(*coroutines):
    jobs = [asyncio.create_task(coro) for coro in coroutines]
    try:
        done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        for job in done:
            job.result()
    finally:
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


def create_relay(client, origin, secret, openai_key, fish_key, **options):
    async def post(token, payload):
        return await client.post(f"{origin}/v1/realtime/lease",
            headers={"Authorization": f"Bearer {token}", "X-Pilingual-Relay-Key": secret}, json=payload)

    async def release(token, call_id):
        await post(token, {"operation": "release", "callId": call_id})

    async def lease(token, call_id, sequence, settings):
        try:
            response = await post(token, {**settings, "callId": call_id, "sequence": sequence})
            payload = response.json()
        except (HTTPError, ValueError):
            raise RelayError("lease_unavailable") from None
        if not response.is_success:
            code = payload.get("code") if isinstance(payload, dict) else None
            raise RelayError(code if code in {"device_revoked", "realtime_inactive",
                "lease_expired", "live_limit_reached", "voice_not_found"} else "lease_unavailable")
        if (not isinstance(payload, dict) or type(payload.get("expiresAt")) is not int or
                "referenceId" not in payload or not isinstance(payload["referenceId"], (str, type(None)))):
            raise RelayError("lease_unavailable")
        return payload

    return RealtimeRelay(openai_key, fish_key, lease, release=release, **options)


async def serve_media(host, port, origin, secret, openai_key, fish_key):
    async with AsyncClient(timeout=4, follow_redirects=False) as client:
        relay = create_relay(client, origin, secret, openai_key, fish_key)
        async with serve(relay.handle, host, port, max_size=FRAME_BYTES + 1,
                         max_queue=4, compression=None, close_timeout=1) as server:
            await server.serve_forever()


def convex_settings():
    origin = os.environ.get("PILINGUAL_CONVEX_SITE_URL", "").strip().rstrip("/")
    secret = os.environ.get("PILINGUAL_REALTIME_RELAY_SECRET", "").strip()
    address = urlsplit(origin)
    if (address.scheme != "https" or not address.hostname or address.username or address.password
            or address.path or address.query or address.fragment or not re.fullmatch(r"[!-~]{32,128}", secret)):
        raise ValueError("Set PILINGUAL_CONVEX_SITE_URL and PILINGUAL_REALTIME_RELAY_SECRET.")
    return origin, secret


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8768)
    args = parser.parse_args()
    try:
        origin, secret = convex_settings()
    except ValueError as error:
        parser.error(str(error))
    from voice_providers import VoiceConfigError, provider_config
    try:
        _, key, _ = provider_config("openai_live_translate")
        _, fish, _ = provider_config("fish_audio", required=False)
    except VoiceConfigError as error:
        parser.error(str(error))
    try:
        asyncio.run(serve_media("127.0.0.1", args.port, origin, secret, key, fish))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
