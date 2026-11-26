"""ASGI entrypoint for the managed Pilingual relay."""

import asyncio
import os

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from httpx import AsyncClient

from realtime_relay import bearer_token, convex_settings, create_relay


# Leave time for upstream disconnect and Convex lease release before the 300-second function cap.
CONNECTION_SECONDS = 280
app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, redirect_slashes=False)


def relay_settings():
    origin, secret = convex_settings()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()
    fish_key = os.environ.get("FISH_API_KEY", "").strip()
    if not openai_key:
        raise ValueError("Set OPENAI_API_KEY.")
    return origin, secret, openai_key, fish_key


@app.get("/health")
async def health():
    try:
        relay_settings()
        return JSONResponse({"status": "ok"}, headers={"Cache-Control": "no-store"})
    except ValueError:
        return JSONResponse({"status": "unavailable"}, status_code=503, headers={"Cache-Control": "no-store"})


class MediaSocket:
    def __init__(self, websocket):
        self._websocket = websocket
        self._send_lock = asyncio.Lock()

    async def recv(self):
        event = await self._websocket.receive()
        if event["type"] == "websocket.disconnect":
            raise WebSocketDisconnect(event["code"], event.get("reason"))
        binary = event.get("bytes")
        return binary if binary is not None else event["text"]

    async def __aiter__(self):
        while True:
            yield await self.recv()

    async def send(self, message):
        async with self._send_lock:
            if isinstance(message, bytes):
                await self._websocket.send_bytes(message)
            else:
                await self._websocket.send_text(message)

    async def close(self, code, reason):
        await self._websocket.close(code, reason)


@app.websocket("/v1/media")
async def media(websocket: WebSocket):
    authorization = websocket.headers.getlist("authorization")
    token = bearer_token(authorization[0]) if len(authorization) == 1 else None
    if token is None or websocket.scope["query_string"]:
        await websocket.close(1008)
        return
    try:
        settings = relay_settings()
    except ValueError:
        await websocket.close(1013)
        return

    await websocket.accept()
    source_transcript = os.environ.get("PILINGUAL_REALTIME_SOURCE_TRANSCRIPT") == "1"
    try:
        async with AsyncClient(timeout=4, follow_redirects=False, trust_env=False) as client:
            relay = create_relay(client, *settings, source_transcript=source_transcript)
            try:
                async with asyncio.timeout(CONNECTION_SECONDS):
                    await relay.handle(MediaSocket(websocket), token=token)
            except TimeoutError:
                await websocket.close(1012, "relay_restart")
    except WebSocketDisconnect:
        pass
