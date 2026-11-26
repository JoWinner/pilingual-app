import asyncio
import base64
import json
from unittest import IsolatedAsyncioTestCase

from websockets.asyncio.server import serve

from realtime_translation import FRAME_BYTES, TranslationSession


class TranslationSessionTest(IsolatedAsyncioTestCase):
    async def test_waits_for_provider_startup_longer_than_five_seconds(self):
        async def provider(socket):
            await socket.recv()
            await asyncio.sleep(5.1)
            await socket.send('{"type":"session.updated"}')
            await socket.wait_closed()

        async with serve(provider, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with TranslationSession("fixture-key", "pt", endpoint=f"ws://127.0.0.1:{port}"):
                pass

    async def test_configures_language_and_streams_audio_and_final_deltas(self):
        received = []

        async def provider(socket):
            await socket.send(json.dumps({"type": "session.created"}))
            received.append(json.loads(await socket.recv()))
            await socket.send(json.dumps({"type": "session.updated"}))
            received.append(json.loads(await socket.recv()))
            await socket.send(json.dumps({"type": "session.output_audio.delta",
                                          "delta": "AQABAA==", "elapsed_ms": 200}))
            await socket.send(json.dumps({"type": "session.output_transcript.delta",
                                          "delta": "Olá", "elapsed_ms": 200}))
            received.append(json.loads(await socket.recv()))
            await socket.send(json.dumps({"type": "session.closed"}))

        async with serve(provider, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with TranslationSession("fixture-key", "pt", endpoint=f"ws://127.0.0.1:{port}") as session:
                frame = bytes(FRAME_BYTES)
                await session.send(frame)
                audio = await asyncio.wait_for(anext(session.events()), 1)
                caption = await asyncio.wait_for(anext(session.events()), 1)
                await session.finish()
        self.assertEqual(received[0]["session"]["audio"]["output"], {"language": "pt"})
        self.assertEqual(received[1]["type"], "session.input_audio_buffer.append")
        self.assertEqual(base64.b64decode(received[1]["audio"]), frame)
        self.assertEqual((audio.kind, audio.value, audio.elapsed_ms), ("audio", b"\x01\x00" * 2, 200))
        self.assertEqual((caption.kind, caption.value), ("translation", "Olá"))
        self.assertEqual(received[2], {"type": "session.close"})

    async def test_rejects_incomplete_input_blocks_before_writing(self):
        async def provider(socket):
            await socket.recv()
            await socket.send(json.dumps({"type": "session.updated"}))
            request = json.loads(await socket.recv())
            self.assertEqual(request["type"], "session.close")
            await socket.send(json.dumps({"type": "session.closed"}))

        async with serve(provider, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with TranslationSession("fixture-key", "en", endpoint=f"ws://127.0.0.1:{port}") as session:
                with self.assertRaises(ValueError):
                    await session.send(bytes(FRAME_BYTES - 2))
                await session.finish()
