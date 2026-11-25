"""Hosted relay tests, run with the isolated relay dependencies installed."""

import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
from unittest import TestCase
from unittest.mock import patch

from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient
from httpx import AsyncClient, Headers, MockTransport, Response

from relay_host import app as host
from relay_host.stage import stage
from realtime_relay import create_relay
from realtime_translation import FRAME_BYTES, TranslationEvent


ENV = {
    "OPENAI_API_KEY": "fixture-openai",
    "PILINGUAL_CONVEX_SITE_URL": "https://fixture.convex.site",
    "PILINGUAL_REALTIME_RELAY_SECRET": "s" * 40,
    "PILINGUAL_REALTIME_SOURCE_TRANSCRIPT": "1",
}
HEADERS = {"Authorization": "Bearer " + "d" * 40}
SETTINGS = {"localLanguage": "en", "callerLanguage": "pt", "voiceId": "standard"}


class FakeTranslation:
    def __init__(self, key, target, *, source_transcript):
        assert key == "fixture-openai"
        assert source_transcript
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
            yield TranslationEvent("source", f"{self.target} source")
            yield TranslationEvent("translation", f"{self.target} translation")
            yield TranslationEvent("audio", pcm[:2])


class RelayHostingTests(TestCase):
    def setUp(self):
        self.requests = []
        self.allowed = True
        self.enterContext(patch.dict("os.environ", ENV, clear=True))
        self.enterContext(patch.object(host, "create_relay", side_effect=self.create_relay))
        self.client = self.enterContext(TestClient(host.app))

    def create_relay(self, client, *args, **kwargs):
        return create_relay(client, *args, translation=FakeTranslation, **kwargs)

    def convex(self, request):
        self.assertEqual(str(request.url), "https://fixture.convex.site/v1/realtime/lease")
        self.assertEqual(request.headers["Authorization"], HEADERS["Authorization"])
        self.assertEqual(request.headers["X-Pilingual-Relay-Key"], ENV["PILINGUAL_REALTIME_RELAY_SECRET"])
        payload = json.loads(request.content)
        self.requests.append(payload)
        if payload.get("operation") == "release":
            return Response(200, json={})
        if not self.allowed:
            return Response(401, json={"code": "device_revoked"})
        return Response(200, json={"expiresAt": int(time() * 1000) + 10_000, "referenceId": None})

    def relay_http(self):
        return patch.object(host, "AsyncClient", side_effect=lambda **kwargs:
                            AsyncClient(transport=MockTransport(self.convex), **kwargs))

    def test_health_reports_configuration_without_contacting_upstream(self):
        self.assertEqual(self.client.get("/health").json(), {"status": "ok"})
        with patch.dict("os.environ", {"OPENAI_API_KEY": ""}):
            response = self.client.get("/health")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json(), {"status": "unavailable"})
        self.assertEqual(self.client.get("/docs").status_code, 404)
        self.assertEqual(self.requests, [])

    def test_unauthorized_and_unknown_websocket_routes_fail_before_lease(self):
        routes = [("/v1/media", {}), ("/media", HEADERS), ("/v1/media?token=fixture", HEADERS),
                  ("/v1/media", Headers(list(HEADERS.items()) * 2))]
        for route, headers in routes:
            with self.subTest(route=route), self.assertRaises(WebSocketDisconnect):
                with self.client.websocket_connect(route, headers=headers):
                    self.fail("Untrusted handshake was accepted")
        self.assertEqual(self.requests, [])

    def test_revoked_device_gets_existing_error_protocol(self):
        self.allowed = False
        with self.relay_http(), self.client.websocket_connect("/v1/media", headers=HEADERS) as websocket:
            websocket.send_json(SETTINGS)
            self.assertEqual(websocket.receive_json(), {"type": "error", "code": "device_revoked"})

    def test_both_routes_deliver_captions_and_audio_and_release_on_rotation(self):
        with self.relay_http(), patch.object(host, "CONNECTION_SECONDS", 0.5), \
                self.client.websocket_connect("/v1/media", headers=HEADERS) as websocket:
            websocket.send_json(SETTINGS)
            self.assertEqual(websocket.receive_json(), {"type": "ready"})
            for route, target in enumerate(("pt", "en")):
                frame = bytes([route]) + bytes(FRAME_BYTES)
                websocket.send_bytes(frame)
                self.assertEqual(websocket.receive_json(), {"type": "source", "route": route, "text": f"{target} source"})
                self.assertEqual(websocket.receive_json(), {"type": "caption", "route": route, "text": f"{target} translation"})
                self.assertEqual(websocket.receive_bytes(), frame[:3])
            with self.assertRaises(WebSocketDisconnect) as disconnected:
                websocket.receive_json()
            self.assertEqual(disconnected.exception.code, 1012)
        self.assertEqual(len(self.requests), 2)
        self.assertEqual(self.requests[0], {**SETTINGS, "callId": self.requests[0]["callId"], "sequence": 0})
        self.assertEqual(self.requests[1], {"operation": "release", "callId": self.requests[0]["callId"]})

    def test_invalid_audio_stops_the_lease_and_preserves_the_error(self):
        with self.relay_http(), self.client.websocket_connect("/v1/media", headers=HEADERS) as websocket:
            websocket.send_json(SETTINGS)
            self.assertEqual(websocket.receive_json(), {"type": "ready"})
            websocket.send_bytes(bytes(FRAME_BYTES + 2))
            self.assertEqual(websocket.receive_json(), {"type": "error", "code": "invalid_audio_frame"})
        self.assertEqual(self.requests[1], {"operation": "release", "callId": self.requests[0]["callId"]})

    def test_stage_only_copies_the_relay_runtime_and_host_configuration(self):
        with TemporaryDirectory() as folder:
            bundle = Path(folder) / "relay"
            stage(bundle)
            names = {path.name for path in bundle.iterdir()}
            self.assertEqual(names, {".python-version", ".vercelignore", "app.py", "vercel.json", "requirements.txt",
                                     "realtime_relay.py", "realtime_translation.py", "fish_realtime.py"})
            with self.assertRaises(FileExistsError):
                stage(bundle)
