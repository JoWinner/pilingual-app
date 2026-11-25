import asyncio
from unittest import IsolatedAsyncioTestCase

import msgpack
from websockets.asyncio.server import serve

from fish_realtime import FishSpeechSession


class FishSpeechTest(IsolatedAsyncioTestCase):
    async def test_keeps_reference_and_flushes_short_incremental_text(self):
        requests = []

        async def provider(socket):
            async for packet in socket:
                event = msgpack.unpackb(packet)
                requests.append(event)
                if event["event"] == "flush":
                    await socket.send(msgpack.packb({"event": "audio", "audio": b"\x01\x00"}))
                if event["event"] == "stop":
                    await socket.send(msgpack.packb({"event": "finish", "reason": "stop"}))
                    break

        async with serve(provider, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            async with FishSpeechSession("fake-key", "my-clone", "pt",
                                         endpoint=f"ws://127.0.0.1:{port}") as session:
                await session.say("Sim.")
                self.assertEqual(await asyncio.wait_for(anext(session.audio()), 1), b"\x01\x00")
                await session.end_input()
                self.assertEqual([pcm async for pcm in session.audio()], [])
        self.assertEqual([item["event"] for item in requests], ["start", "text", "flush", "stop"])
        self.assertEqual(requests[0]["request"]["reference_id"], "my-clone")
        self.assertEqual(requests[0]["request"]["format"], "pcm")
        self.assertEqual(requests[1]["text"], "Sim.")
