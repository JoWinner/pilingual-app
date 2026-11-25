"""Exercise cloud voice requests without credentials or network access."""
import io
import json
import tempfile
import unittest
from pathlib import Path
from queue import Queue
from threading import Event
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError

import httpx

from control_board import Board, Store, validate_settings
import voice_providers
from voice_providers import VoiceError, load_cloud_voice


class CloudVoiceTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.config = Path(folder) / "voice-providers.ini"
        self.config.write_text(
            "[fish_audio]\napi_key = fish-test\nvoice_en = fish-en\nvoice_zh = fish-zh\n"
            "[elevenlabs]\napi_key = eleven-test\nvoice_en = eleven-en\nvoice_zh = eleven-zh\n",
            encoding="utf-8",
        )

    def test_clone_selection_requires_a_cloud_dubbing_provider(self):
        settings = {"voice_provider": "fish_audio", "voice_clone": "clone123"}
        self.assertEqual(validate_settings(settings)["voice_clone"], "clone123")
        with self.assertRaises(ValueError):
            validate_settings(settings | {"voice_provider": "local"})

    def test_fish_clone_is_private_and_pending_until_trained(self):
        def respond(request):
            self.assertEqual(request.headers["authorization"], "Bearer fish-test")
            if request.method == "POST":
                self.assertEqual(request.url.path, "/model")
                for field in (b'name="voices"', b'name="visibility"', b'private', b'fast'):
                    self.assertIn(field, request.content)
                return httpx.Response(201, json={"_id": "clone123", "state": "training"})
            self.assertEqual(request.url.path, "/model/clone123")
            return httpx.Response(200, json={"state": "trained"})

        with patch("voice_providers.Client", return_value=httpx.Client(transport=httpx.MockTransport(respond))):
            clone = voice_providers.create_clone("fish_audio", "My voice", ("sample.wav", b"sample", "audio/wav"),
                                                 path=self.config)
        self.assertEqual(clone["status"], "processing")
        with patch("voice_providers.Client", return_value=httpx.Client(transport=httpx.MockTransport(respond))):
            self.assertEqual(voice_providers.clone_status("fish_audio", clone["id"], path=self.config), "ready")

    def test_eleven_clone_honors_verification(self):
        def respond(request):
            self.assertEqual(request.headers["xi-api-key"], "eleven-test")
            if request.method == "POST":
                self.assertEqual(request.url.path, "/v1/voices/add")
                self.assertIn(b'My voice', request.content)
                return httpx.Response(200, json={"voice_id": "clone123", "requires_verification": True})
            self.assertEqual(request.url.path, "/v1/voices/clone123")
            return httpx.Response(200, json={"voice_verification": {"requires_verification": True,
                                                                   "is_verified": False}})

        with patch("voice_providers.Client", return_value=httpx.Client(transport=httpx.MockTransport(respond))):
            clone = voice_providers.create_clone("elevenlabs", "My voice", ("sample.mp3", b"sample", "audio/mpeg"),
                                                 path=self.config)
        self.assertEqual(clone["status"], "verification")
        with patch("voice_providers.Client", return_value=httpx.Client(transport=httpx.MockTransport(respond))):
            self.assertEqual(voice_providers.clone_status("elevenlabs", clone["id"], path=self.config), "verification")

    def test_saved_clone_reopens_and_only_replaces_the_outgoing_voice(self):
        path = self.config.with_name("board.sqlite3")
        Store(path).save_clone({"provider": "fish_audio", "id": "clone123", "name": "My voice", "status": "ready"})
        board = Board(Store(path))
        settings = validate_settings({"voice_provider": "fish_audio", "voice_clone": "clone123"})
        with patch("control_board.clone_status", return_value="ready"), \
                patch("control_board.load_cloud_voice", wraps=lambda provider, **kwargs:
                      load_cloud_voice(provider, self.config, **kwargs)):
            outgoing, incoming = board.call_voices(settings)
        self.assertEqual(outgoing.voices, {"zh": "clone123"})
        self.assertEqual(incoming.voices["en"], "fish-en")
        self.assertEqual(board.state(None)["clones"][0]["name"], "My voice")

    def test_cloned_call_needs_no_configured_voice_ids_and_uses_local_incoming(self):
        self.config.write_text("[fish_audio]\napi_key = fish-test\n", encoding="utf-8")
        board = Board(Store(self.config.with_name("board.sqlite3")))
        board.store.save_clone({"provider": "fish_audio", "id": "clone123", "name": "My voice", "status": "ready"})
        settings = validate_settings({"voice_provider": "fish_audio", "voice_clone": "clone123"})
        with patch("control_board.clone_status", return_value="ready"), \
                patch("control_board.load_cloud_voice", wraps=lambda provider, **kwargs:
                      load_cloud_voice(provider, self.config, **kwargs)):
            outgoing, incoming = board.call_voices(settings)
        self.assertEqual(outgoing.voices, {"zh": "clone123"})
        self.assertIsNone(incoming)

    def test_start_rechecks_readiness_before_using_a_saved_clone(self):
        board = Board(Store(self.config.with_name("board.sqlite3")))
        board.store.save_clone({"provider": "elevenlabs", "id": "clone123", "name": "My voice", "status": "ready"})
        settings = validate_settings({"voice_provider": "elevenlabs", "voice_clone": "clone123"})
        with patch("control_board.clone_status", return_value="verification"), \
                patch("control_board.load_cloud_voice") as load:
            with self.assertRaisesRegex(ValueError, "Verify this clone"):
                board.call_voices(settings)
            load.assert_not_called()
        self.assertEqual(board.state(None)["clones"][0]["status"], "verification")

    @patch("voice_providers.OPENER.open")
    def test_both_services_request_mono_pcm_and_select_target_voice(self, open_request):
        for provider, url, auth, expected_body in (
            ("fish_audio", "https://api.fish.audio/v1/tts", ("Authorization", "Bearer fish-test"),
             {"text": "你好", "format": "pcm", "sample_rate": 16000, "reference_id": "fish-zh",
              "latency": "balanced", "language": "zh"}),
        ):
            with self.subTest(provider=provider):
                audio = io.BytesIO(b"\x01\x02\x03\x04")
                audio.headers = {"Content-Type": "application/octet-stream"}
                open_request.return_value = audio
                voice = load_cloud_voice(provider, self.config)
                self.assertEqual(b"".join(voice.chunks("你好", "zh", Event())), b"\x01\x02\x03\x04")
                request = open_request.call_args.args[0]
                self.assertEqual(request.full_url, url)
                self.assertEqual(request.get_header(auth[0]), auth[1])
                self.assertEqual(json.loads(request.data), expected_body)
                self.assertTrue(audio.closed)

    def test_eleven_v4_streams_requested_language_and_pcm_through_sdk(self):
        def respond(request):
            self.assertEqual(request.url.path, "/v1/text-to-speech/eleven-zh/stream")
            self.assertEqual(request.url.params["output_format"], "pcm_16000")
            self.assertEqual(request.headers["xi-api-key"], "eleven-test")
            self.assertEqual(json.loads(request.content),
                             {"text": "你好", "model_id": "eleven_v4", "language_code": "zh"})
            return httpx.Response(200, content=b"\x01\x02\x03\x04")

        with patch("voice_providers.Client", return_value=httpx.Client(transport=httpx.MockTransport(respond))):
            voice = load_cloud_voice("elevenlabs", self.config)
            self.assertEqual(b"".join(voice.chunks("你好", "zh", Event())), b"\x01\x02\x03\x04")

    @patch("voice_providers.OPENER.open")
    def test_stream_handles_split_samples_and_closes_on_stop(self, open_request):
        class SplitAudio(io.BytesIO):
            def read1(self, size):
                return super().read(3)

        audio = SplitAudio(b"\x01\x02\x03\x04\x05\x06")
        audio.headers = {"Content-Type": "audio/pcm"}
        open_request.return_value = audio
        stopped = Event()
        stream = load_cloud_voice("fish_audio", self.config).chunks("Hello", "en", stopped)
        self.assertEqual(next(stream), b"\x01\x02")
        stopped.set()
        self.assertEqual(list(stream), [])
        self.assertTrue(audio.closed)

    @patch("voice_providers.OPENER.open")
    def test_provider_errors_never_include_response_body(self, open_request):
        open_request.side_effect = HTTPError(
            "https://api.fish.audio/v1/tts", 401, "bad fish-test", {}, io.BytesIO(b"fish-test")
        )
        with self.assertRaisesRegex(VoiceError, "Fish Audio.*API key") as caught:
            list(load_cloud_voice("fish_audio", self.config).chunks("Hello", "en", Event()))
        self.assertNotIn("fish-test", str(caught.exception))

    def test_missing_configuration_names_the_setup_file(self):
        self.config.unlink()
        with self.assertRaisesRegex(ValueError, "voice-providers.ini"):
            load_cloud_voice("fish_audio", self.config)

    def test_elevenlabs_can_use_a_key_from_cli_onboarding(self):
        self.config.write_text("[elevenlabs]\nvoice_en = eleven-en\nvoice_zh = eleven-zh\n",
                               encoding="utf-8")
        self.config.with_name(".env").write_text("ELEVENLABS_API_KEY=onboard-test\n", encoding="utf-8")
        with patch.dict("os.environ", {"ELEVENLABS_API_KEY": ""}):
            self.assertEqual(load_cloud_voice("elevenlabs", self.config).api_key, "onboard-test")

    def test_ini_keys_take_priority_over_environment_keys(self):
        with patch.dict("os.environ", {"FISH_API_KEY": "environment-fish",
                                       "ELEVENLABS_API_KEY": "environment-eleven"}):
            for provider, expected in (("fish_audio", "fish-test"), ("elevenlabs", "eleven-test")):
                with self.subTest(provider=provider):
                    self.assertEqual(load_cloud_voice(provider, self.config).api_key, expected)

    def test_fish_can_use_an_environment_key_when_ini_key_is_blank(self):
        self.config.write_text("[fish_audio]\napi_key =\nvoice_en = fish-en\nvoice_zh = fish-zh\n",
                               encoding="utf-8")
        with patch.dict("os.environ", {"FISH_API_KEY": " environment-fish "}):
            self.assertEqual(load_cloud_voice("fish_audio", self.config).api_key, "environment-fish")

    def test_optional_provider_key_can_be_absent_but_not_invalid(self):
        self.config.write_text("[fish_audio]\n", encoding="utf-8")
        with patch.dict("os.environ", {"FISH_API_KEY": ""}):
            self.assertEqual(voice_providers.provider_config("fish_audio", self.config, required=False)[1], "")
            self.config.write_text("[fish_audio]\napi_key = invalid key\n", encoding="utf-8")
            with self.assertRaises(voice_providers.VoiceConfigError):
                voice_providers.provider_config("fish_audio", self.config, required=False)

    def test_openai_environment_fallback_works_without_an_ini_section(self):
        with patch.dict("os.environ", {"OPENAI_API_KEY": " fixture-env-openai "}):
            self.assertEqual(voice_providers.provider_config("openai_live_translate", self.config)[1],
                             "fixture-env-openai")

    def test_missing_openai_key_names_the_ini_section(self):
        with patch.dict("os.environ", {"OPENAI_API_KEY": ""}):
            with self.assertRaisesRegex(voice_providers.VoiceConfigError, "openai_live_translate.*voice-providers.ini"):
                voice_providers.provider_config("openai_live_translate", self.config)

    def test_board_defaults_old_requests_to_local_and_accepts_both_providers(self):
        self.assertEqual(validate_settings({})["voice_provider"], "local")
        for provider in ("fish_audio", "elevenlabs"):
            self.assertEqual(validate_settings({"voice_provider": provider})["voice_provider"], provider)
        with self.assertRaises(ValueError):
            validate_settings({"voice_provider": "arbitrary"})

    def test_cloud_audio_reaches_each_existing_route_before_response_finishes(self):
        import airpods_call as call

        for provider, source, target, device in (
            ("fish_audio", "en", "zh", 102),
            ("elevenlabs", "zh", "en", 104),
        ):
            with self.subTest(provider=provider):
                stopped = Event()
                pending = Queue()
                pending.put((None, perf_counter()))
                capture = SimpleNamespace(pending=pending, allowed=lambda _: True, label="Test")
                events = []

                def emit(kind, **detail):
                    events.append((kind, detail))
                    if kind == "playback":
                        stopped.set()

                with patch.object(call, "recognize", return_value="Speech"), \
                        patch.object(call.sd, "RawOutputStream") as output, \
                        patch("voice_providers.OPENER.open") as open_request, \
                        patch("voice_providers.ElevenLabs") as client:
                    stream = output.return_value.__enter__.return_value
                    frames = iter((b"\x01\x02", b"\x03\x04", b""))

                    class StreamingAudio(io.BytesIO):
                        def read1(self, size):
                            chunk = next(frames)
                            if not chunk:
                                stream.write.assert_any_call(b"\x01\x02")
                            return chunk

                    audio = StreamingAudio()
                    audio.headers = {"Content-Type": "audio/pcm"}
                    open_request.return_value = audio

                    def sdk_audio():
                        with audio:
                            while chunk := audio.read1(4):
                                yield chunk

                    client.return_value.text_to_speech.stream.side_effect = lambda **kwargs: sdk_audio()
                    call.dub(capture, None, lambda text: "Translated", None, source, target, device, stopped, emit=emit,
                             cloud_voice=load_cloud_voice(provider, self.config))
                self.assertEqual(output.call_args.kwargs["device"], device)
                self.assertEqual(output.call_args.kwargs["samplerate"], 16000)
                self.assertEqual([kind for kind, _ in events], ["phrase", "playback"])
                self.assertEqual(events[0][1]["target"], target)
                self.assertEqual(events[1][1]["voice_provider"], provider)
                self.assertTrue(audio.closed)
