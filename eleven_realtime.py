"""Async selected-voice output for the realtime call engine."""
import asyncio
from contextlib import suppress

from elevenlabs import AsyncElevenLabs
from elevenlabs.core.api_error import ApiError
from httpx import AsyncClient, TransportError

from languages import LANGUAGES
from voice_providers import VoiceError


class ElevenSpeechSession:
    def __init__(self, voice, language):
        self._voice = voice
        self._language = language
        self._audio = asyncio.Queue(maxsize=8)
        self._clauses = asyncio.Queue(maxsize=8)

    async def __aenter__(self):
        self._transport = AsyncClient(timeout=8, follow_redirects=False)
        self._client = AsyncElevenLabs(api_key=self._voice.api_key, httpx_client=self._transport)
        self._worker = asyncio.create_task(self._synthesize())
        return self

    async def __aexit__(self, *_):
        self._worker.cancel()
        with suppress(asyncio.CancelledError):
            await self._worker
        await self._transport.aclose()

    async def say(self, text):
        await self._clauses.put(text)

    async def _synthesize(self):
        try:
            while (text := await self._clauses.get()) is not None:
                await self._stream(text)
        except Exception as error:
            await self._audio.put(error)
        else:
            await self._audio.put(None)

    async def _stream(self, text):
        tail = b''
        received = 0
        language = None if self._voice.model == 'eleven_multilingual_v2' else LANGUAGES[self._language].model_code
        try:
            stream = self._client.text_to_speech.stream(
                voice_id=self._voice.voices[self._language], text=text, model_id=self._voice.model,
                language_code=language, output_format='pcm_24000', request_options={'max_retries': 0})
            async for chunk in stream:
                pcm = tail + chunk
                length = len(pcm) - len(pcm) % 2
                tail = pcm[length:]
                if length:
                    received += length
                    await self._audio.put(pcm[:length])
            if tail or not received:
                raise VoiceError('ElevenLabs returned incomplete audio.')
        except ApiError as error:
            messages = {401: 'ElevenLabs rejected the API key.', 403: 'ElevenLabs rejected the voice or permissions.',
                        402: 'ElevenLabs requires available credits.', 404: 'ElevenLabs could not find this voice or model.',
                        429: 'ElevenLabs is rate-limiting speech. Try again shortly.'}
            raise VoiceError(messages.get(error.status_code, 'ElevenLabs could not generate speech.')) from None
        except TransportError:
            raise VoiceError('The ElevenLabs audio connection was interrupted.') from None

    async def end_input(self):
        await self._clauses.put(None)

    async def audio(self):
        while (chunk := await self._audio.get()) is not None:
            if isinstance(chunk, Exception):
                raise chunk
            yield chunk
