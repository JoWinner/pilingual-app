import asyncio
import base64
import json
from contextlib import AsyncExitStack
from functools import partial
from time import time
from unittest import IsolatedAsyncioTestCase

import msgpack
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve

from fish_realtime import FishSpeechSession
from realtime_client import RelayClient
from realtime_relay import RealtimeRelay
from realtime_translation import FRAME_BYTES, TranslationError, TranslationEvent, TranslationSession


class RelayTest(IsolatedAsyncioTestCase):
    async def test_cold_authorization_can_take_more_than_two_seconds(self):
        async def lease(*_):
            await asyncio.sleep(2.1)
            return {"expiresAt": int(time() * 1000) + 10000, "referenceId": None, "remainingMs": 50000}

        class Provider:
            def __init__(self, *_): pass
            async def __aenter__(self): return self
            async def __aexit__(self, *_): pass
            async def events(self):
                while True:
                    await asyncio.sleep(10)
                    yield None

        relay = RealtimeRelay("fixture-key", "", lease, translation=Provider)
        async with serve(relay.handle, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with RelayClient(f"ws://127.0.0.1:{port}/v1/media", "c" * 32, "en", "pt"):
                pass

    async def test_authenticated_relay_routes_openai_and_fish_wire_protocols(self):
        spoken = []

        async def fake_openai(socket):
            update = json.loads(await socket.recv())
            language = update["session"]["audio"]["output"]["language"]
            await socket.send('{"type":"session.updated"}')
            source = json.loads(await socket.recv())
            self.assertEqual(len(base64.b64decode(source["audio"])), FRAME_BYTES)
            delta = "AAQ=" if language == "en" else "AAg="
            await socket.send(json.dumps({"type": "session.output_audio.delta", "delta": delta}))
            if language == "pt":
                await socket.send('{"type":"session.output_transcript.delta","delta":"Sim"}')
            await socket.wait_closed()

        async def fake_fish(socket):
            setup = msgpack.unpackb(await socket.recv())
            self.assertEqual(setup["request"]["reference_id"], "fixture-reference")
            text = msgpack.unpackb(await socket.recv())
            spoken.append(text["text"])
            self.assertEqual(msgpack.unpackb(await socket.recv())["event"], "flush")
            await socket.send(msgpack.packb({"event": "audio", "audio": b"\x00\x10"}))
            await socket.wait_closed()

        async def lease(token, _call, _sequence, settings):
            self.assertEqual(token, "c" * 32)
            self.assertEqual(settings["voiceId"], "fixture-voice-record")
            return {"expiresAt": int(time() * 1000) + 10000, "referenceId": "fixture-reference", "remainingMs": 50000}

        async with AsyncExitStack() as stack:
            async def local(handler):
                server = await stack.enter_async_context(serve(handler, "127.0.0.1", 0))
                return "ws://127.0.0.1:" + str(server.sockets[0].getsockname()[1])

            translator = partial(TranslationSession, endpoint=await local(fake_openai))
            synthesizer = partial(FishSpeechSession, endpoint=await local(fake_fish))
            relay = RealtimeRelay("fixture-openai-key", "fixture-fish-key", lease,
                                  translation=translator, synthesis=synthesizer)
            endpoint = (await local(relay.handle)) + "/v1/media"
            client = await stack.enter_async_context(RelayClient(
                endpoint, "c" * 32, "en", "pt", voice_id="fixture-voice-record"))
            listener = asyncio.create_task(client.receive())
            outgoing, incoming = client.legs
            try:
                await outgoing.send(bytes(FRAME_BYTES))
                await incoming.send(bytes(FRAME_BYTES))
                self.assertEqual((await asyncio.wait_for(anext(incoming.events()), 2)).value, b"\x00\x04")
                events = outgoing.events()
                self.assertEqual((await asyncio.wait_for(anext(events), 2)).value, "Sim")
                self.assertEqual((await asyncio.wait_for(anext(events), 2)).value, b"\x00\x10")
                self.assertEqual(spoken, ["Sim"])
            finally:
                listener.cancel()
                await asyncio.gather(listener, return_exceptions=True)

    async def test_relay_redirect_cannot_change_the_audio_destination(self):
        redirected = asyncio.Event()

        async def unexpected(socket):
            redirected.set()
            await socket.recv()
            await socket.send('{"type":"ready"}')

        async with serve(unexpected, "127.0.0.1", 0) as other:
            port = other.sockets[0].getsockname()[1]

            def redirect(connection, _request):
                response = connection.respond(302, "Redirecting")
                response.headers["Location"] = f"ws://127.0.0.1:{port}/v1/media"
                return response

            async def handler(_socket):
                self.fail("The redirect server must not upgrade the request.")

            async with serve(handler, "127.0.0.1", 0, process_request=redirect) as relay:
                origin = relay.sockets[0].getsockname()[1]
                with self.assertRaises(TranslationError):
                    async with RelayClient(f"ws://127.0.0.1:{origin}/v1/media", "b" * 32, "en", "pt"):
                        pass
        self.assertFalse(redirected.is_set())

    async def test_transmits_only_after_lease_and_keeps_both_directions_separate(self):
        leased = []

        async def lease(token, call_id, sequence, settings):
            leased.append((token, call_id, sequence, settings))
            return {"expiresAt": int(time() * 1000) + 10000, "referenceId": None, "remainingMs": 50000}

        class Provider:
            def __init__(self, _key, target):
                self.target = target
                self.input = asyncio.Queue()

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_):
                pass

            async def send(self, pcm):
                await self.input.put(pcm)

            async def events(self):
                while True:
                    pcm = await self.input.get()
                    self_byte = b"\x01" if self.target == "pt" else b"\x02"
                    yield TranslationEvent("audio", self_byte + pcm[1:2])

        relay = RealtimeRelay("test-key", "", lease, translation=Provider)
        async with serve(relay.handle, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with connect(f"ws://127.0.0.1:{port}/v1/media",
                               additional_headers={"Authorization": "Bearer " + "a" * 32}) as client:
                await client.send(json.dumps({"localLanguage": "en", "callerLanguage": "pt", "voiceId": "standard"}))
                self.assertEqual(json.loads(await client.recv())["type"], "ready")
                await client.send(b"\x00" + b"\x55" * FRAME_BYTES)
                await client.send(b"\x01" + b"\x67" * FRAME_BYTES)
                responses = {await asyncio.wait_for(client.recv(), 1) for _ in range(2)}
                self.assertEqual(responses, {b"\x00\x01\x55", b"\x01\x02\x67"})
            async with RelayClient(f"ws://127.0.0.1:{port}/v1/media", "b" * 32, "en", "pt") as relay_client:
                outgoing, incoming = relay_client.legs
                worker = asyncio.create_task(relay_client.receive())
                try:
                    await outgoing.send(b"\x55" * FRAME_BYTES)
                    await incoming.send(b"\x67" * FRAME_BYTES)
                    self.assertEqual((await asyncio.wait_for(anext(outgoing.events()), 1)).value, b"\x01\x55")
                    self.assertEqual((await asyncio.wait_for(anext(incoming.events()), 1)).value, b"\x02\x67")
                finally:
                    worker.cancel()
                    await asyncio.gather(worker, return_exceptions=True)
        self.assertEqual(len(leased), 2)
        self.assertEqual(leased[0][0], "a" * 32)

    async def test_network_batches_are_forwarded_on_the_audio_clock_without_disconnecting(self):
        sent_at = {"pt": [], "en": []}
        async def lease(*_):
            return {"expiresAt": int(time() * 1000) + 10000, "referenceId": None, "remainingMs": 50000}

        class Provider:
            def __init__(self, _key, target):
                self.target, self.input = target, asyncio.Queue()
            async def __aenter__(self): return self
            async def __aexit__(self, *_): pass
            async def send(self, pcm):
                sent_at[self.target].append(asyncio.get_running_loop().time())
                await self.input.put(pcm[:2])
            async def events(self):
                while True:
                    yield TranslationEvent("audio", await self.input.get())

        relay = RealtimeRelay("fixture", "", lease, translation=Provider)
        async with serve(relay.handle, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with RelayClient(f"ws://127.0.0.1:{port}/v1/media", "c" * 32, "en", "pt") as client:
                reader = asyncio.create_task(client.receive())
                try:
                    for _ in range(5):
                        for leg in client.legs: await leg.send(bytes(FRAME_BYTES))
                    for _ in range(5):
                        for leg in client.legs: await asyncio.wait_for(anext(leg.events()), 2)
                    for stamps in sent_at.values(): self.assertGreaterEqual(stamps[-1] - stamps[0], .75)
                    self.assertLess(abs(sent_at["pt"][-1] - sent_at["en"][-1]), .18)
                finally:
                    reader.cancel()
                    await asyncio.gather(reader, return_exceptions=True)
