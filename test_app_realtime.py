"""App integration checks without Windows audio or paid provider requests."""
import asyncio
import tempfile
from contextlib import nullcontext
from pathlib import Path
from threading import Event
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, Mock, patch

import httpx

import app_realtime
import eleven_realtime
from control_board import Board, CustomerBoard, CustomerStore, Store, customer_settings, run_audio_task
from realtime_call import run_realtime_call
from voice_providers import CloudVoice


class AppRealtimeTests(TestCase):
    def test_reconnecting_returns_the_call_screen_to_getting_ready(self):
        store = Store(None)
        self.addCleanup(store.close)
        board = Board(store)
        checked = Event()
        statuses = []

        def reconnect(settings, task, stopped, emit, active):
            emit('ready', message='Streaming')
            emit('preparing', message='Reconnecting translation…')
            statuses.append(board.state(None)['active']['status'])
            checked.set()
            return 'stopped'

        with patch.object(board, 'run_task', side_effect=reconnect):
            board.start(customer_settings({'engine': 'realtime'}), 'session')
            self.assertTrue(checked.wait(2))
        self.assertEqual(statuses, ['starting'])

    def test_call_screen_dispatches_realtime_without_loading_offline_models(self):
        settings = customer_settings({'engine': 'realtime', 'customerVoice': 'standard'})
        stopped = Event()
        with patch('airpods_call.single_session', return_value=nullcontext()), \
                patch('airpods_call.select_routes', return_value='routes'), \
                patch('airpods_call.check_audio'), patch('airpods_call.run_call') as offline, \
                patch('app_realtime.run_app_realtime') as live:
            self.assertEqual(run_audio_task(settings, 'session', stopped, Mock(), lambda _: True,
                                            refresh=False), 'stopped')
        self.assertEqual(live.call_args.args[:2], ('routes', settings))
        offline.assert_not_called()

    def test_managed_realtime_requires_call_consent_and_uses_the_account_relay(self):
        store = CustomerStore(None)
        self.addCleanup(store.close)
        endpoint = 'wss://relay.example/v1/media'
        service = Mock()
        service.account.return_value = {'realtime': {'relayUrl': endpoint, 'remainingMs': 10000}}
        board = CustomerBoard(store, service)
        values = {'engine': 'realtime', 'customerVoice': 'standard', 'language': 'en', 'caller_language': 'pt'}
        with patch.object(Board, 'start') as launch:
            with self.assertRaisesRegex(ValueError, 'Everyone on this call'):
                board.start_for_account(customer_settings(values), 'session')
            launch.assert_not_called()
            board.start_for_account(customer_settings(values | {'realtime_consent': True}), 'session')
            self.assertEqual(launch.call_args.args[0]['_relay_url'], endpoint)

    def test_local_call_screen_is_available_without_customer_activation(self):
        with tempfile.TemporaryDirectory() as folder:
            store = CustomerStore(Path(folder) / 'app.sqlite3')
            self.addCleanup(store.close)
            service = Mock()
            board = CustomerBoard(store, service, local_realtime=True)
            snapshot = board.state(None)
            self.assertTrue(snapshot['local_realtime'])
            self.assertEqual(snapshot['defaults']['engine'], 'realtime')
            self.assertEqual(snapshot['voices'], [])
            self.assertNotIn('realtime_voices', snapshot)
            self.assertNotIn('api_key', str(snapshot))
            service.account.assert_not_called()

    def test_transcript_deltas_update_one_turn_then_start_a_new_turn_after_a_gap(self):
        events = []
        transcript = app_realtime.LiveTranscript(lambda kind, **detail: events.append((kind, detail)), 'en', 'pt')
        transcript.observe('To caller', 'source', 'Hello', 1_000_000_000)
        transcript.observe('To caller', 'caption', 'Olá', 1_100_000_000)
        transcript.observe('To caller', 'caption', '!', 1_200_000_000)
        self.assertEqual(events[-1][1]['translation'], 'Olá!')
        self.assertEqual(events[-1][1]['spoken'], 'Hello')
        self.assertEqual(events[0][1]['phrase'], events[-1][1]['phrase'])
        transcript.observe('To caller', 'caption', 'Outro.', 4_000_000_000)
        self.assertNotEqual(events[-1][1]['phrase'], events[0][1]['phrase'])


class AsyncAppRealtimeTests(IsolatedAsyncioTestCase):
    async def test_elevenlabs_accepts_the_next_clause_while_previous_speech_is_streaming(self):
        release = asyncio.Event()

        class SlowAudio(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield b'\x00\x10' * 24
                await release.wait()

        def respond(request):
            return httpx.Response(200, stream=SlowAudio())

        client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        voice = CloudVoice('elevenlabs', 'eleven_v4', {'pt': 'fixture-voice'}, 'fixture-eleven')
        with patch('eleven_realtime.AsyncClient', return_value=client):
            async with eleven_realtime.ElevenSpeechSession(voice, 'pt') as session:
                try:
                    await asyncio.wait_for(session.say('Primeiro.'), .2)
                    await asyncio.wait_for(session.say('Segundo.'), .2)
                finally:
                    release.set()

    async def test_stop_cancels_connecting_routes_and_closes_audio(self):
        stopped = Event()
        audio = Mock()
        audio.active = True
        audio.__enter__ = Mock(return_value=audio)
        audio.__exit__ = Mock()
        cancelled = []

        async def connecting(*args, **kwargs):
            try:
                await asyncio.Future()
            finally:
                cancelled.append(True)

        with patch('realtime_call.CallAudio', return_value=audio), \
                patch('realtime_call.EchoCancellation'), patch('realtime_call._run_leg', side_effect=connecting):
            task = asyncio.create_task(run_realtime_call('routes', 'en', 'pt', 'fixture', stopped=stopped))
            await asyncio.sleep(.03)
            stopped.set()
            await asyncio.wait_for(task, 1)
        self.assertEqual(len(cancelled), 2)
        audio.__exit__.assert_called_once()

    async def test_elevenlabs_selected_voice_streams_24khz_pcm(self):
        def respond(request):
            self.assertEqual(request.headers['xi-api-key'], 'fixture-eleven')
            self.assertEqual(request.url.path, '/v1/text-to-speech/fixture-voice/stream')
            self.assertEqual(request.url.params['output_format'], 'pcm_24000')
            return httpx.Response(200, content=b'\x00\x10' * 24)

        client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        voice = CloudVoice('elevenlabs', 'eleven_v4', {'pt': 'fixture-voice'}, 'fixture-eleven')
        with patch('eleven_realtime.AsyncClient', return_value=client):
            async with eleven_realtime.ElevenSpeechSession(voice, 'pt') as session:
                await session.say('Olá!')
                await session.end_input()
                self.assertEqual(b''.join([chunk async for chunk in session.audio()]), b'\x00\x10' * 24)
