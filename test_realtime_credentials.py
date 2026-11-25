"""Verify developer entry points use INI credentials without Windows environment keys."""

import io
import tempfile
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from unittest import TestCase
from unittest.mock import AsyncMock, patch

import airpods_call
import realtime_relay
import voice_providers
from scripts import replay_realtime


class RealtimeCredentialTests(TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        config = Path(folder) / "voice-providers.ini"
        config.write_text("[fish_audio]\napi_key = fixture-ini-fish\n"
                          "[openai_live_translate]\napi_key = fixture-ini-openai\n", encoding="utf-8")
        self.enterContext(patch.dict("os.environ", {}, clear=True))
        # Keep real credential parsing while isolating tests from the owner's INI file.
        original = voice_providers.provider_config
        self.enterContext(patch.object(voice_providers, "provider_config",
                                      side_effect=lambda provider, **kwargs: original(provider, config, **kwargs)))

    def test_direct_call_uses_ini_fish_key(self):
        routes = airpods_call.Routes(1, 2, 3, 4)
        with patch.object(airpods_call, "single_session", return_value=nullcontext()), \
                patch.object(airpods_call, "select_routes", return_value=routes), \
                patch("realtime_call.run_realtime_call", new_callable=AsyncMock) as run, \
                redirect_stdout(io.StringIO()):
            result = airpods_call.main(["--realtime", "--caller-language", "pt",
                                        "--fish-reference", "fixture-reference"])
        self.assertEqual(result, 0)
        self.assertEqual(run.call_args.args[3], "fixture-ini-openai")
        self.assertEqual(run.call_args.kwargs["voice_credentials"],
                         ("fixture-ini-fish", "fixture-reference"))

    def test_replay_uses_ini_fish_key(self):
        output = Path(self.enterContext(tempfile.TemporaryDirectory()))
        argv = ["replay", "--local", "local.wav", "--caller", "caller.wav", "--output", str(output),
                "--fish-reference", "fixture-reference"]
        with patch("sys.argv", argv), patch.object(replay_realtime, "read_wav", return_value=b"\0\0"), \
                patch.object(replay_realtime, "replay", new_callable=AsyncMock) as run:
            replay_realtime.main()
        self.assertEqual(run.call_args.args[-1], ("fixture-ini-fish", "fixture-reference"))
        self.assertEqual(run.call_args.args[-2], "fixture-ini-openai")

    def test_relay_uses_ini_fish_key(self):
        with patch.dict("os.environ", {"PILINGUAL_CONVEX_SITE_URL": "https://fixture.convex.site",
                                       "PILINGUAL_REALTIME_RELAY_SECRET": "s" * 32}), \
                patch("sys.argv", ["relay"]), \
                patch.object(realtime_relay, "serve_media", new_callable=AsyncMock) as run:
            realtime_relay.main()
        self.assertEqual(run.call_args.args[-1], "fixture-ini-fish")
        self.assertEqual(run.call_args.args[-2], "fixture-ini-openai")

    def test_openai_ini_key_takes_priority_over_environment(self):
        with patch.dict("os.environ", {"OPENAI_API_KEY": "fixture-env-openai"}):
            self.assertEqual(voice_providers.provider_config("openai_live_translate")[1], "fixture-ini-openai")

    def test_relay_client_does_not_require_local_provider_keys(self):
        with patch.dict("os.environ", {"PILINGUAL_DEVICE_TOKEN": "fixture-device"}), \
                patch.object(airpods_call, "single_session", return_value=nullcontext()), \
                patch.object(airpods_call, "select_routes", return_value=airpods_call.Routes(1, 2, 3, 4)), \
                patch("realtime_client.run_relay_call", new_callable=AsyncMock) as run, \
                redirect_stdout(io.StringIO()):
            result = airpods_call.main(["--realtime", "--relay-url", "ws://127.0.0.1:8768/v1/media"])
        self.assertEqual(result, 0)
        self.assertEqual(run.call_args.args[2], "fixture-device")
