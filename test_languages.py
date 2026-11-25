"""Keep language selection, model routing and regional voices in sync."""
import tempfile
import unittest
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Event, Thread
from unittest.mock import patch

from control_board import Store, validate_settings
from languages import LANGUAGES, translation_steps
from voice_providers import load_cloud_voice


class LanguageTests(unittest.TestCase):
    def test_truncated_download_does_not_become_a_cached_model(self):
        from airpods_translate import download

        class TruncatedModel(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Length", "10")
                self.end_headers()
                self.wfile.write(b"short")

            def log_message(self, *_):
                pass

        with tempfile.TemporaryDirectory() as directory, HTTPServer(("127.0.0.1", 0), TruncatedModel) as server:
            worker = Thread(target=server.handle_request, daemon=True)
            worker.start()
            model = Path(directory) / "model.bin"
            with self.assertRaises(OSError):
                download(f"http://127.0.0.1:{server.server_port}/model.bin", model)
            self.assertFalse(model.exists())
            worker.join(1)

    def test_all_new_choices_work_in_either_direction(self):
        for code in ("de", "pt", "de-at", "de-ch", "ja", "ar", "ru"):
            with self.subTest(code=code):
                self.assertIn(code, LANGUAGES)
                self.assertEqual(validate_settings({"language": code, "caller_language": "en"})["language"], code)
                self.assertEqual(validate_settings({"language": "en", "caller_language": code})["caller_language"], code)
        with self.assertRaises(ValueError):
            validate_settings({"language": "ja", "caller_language": "ja"})

    def test_historical_mandarin_first_sessions_keep_english_as_caller(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "board.sqlite3")
            session = store.create({"mode": "dub", "language": "zh"})
            self.assertEqual(store.report(session)["session"]["settings"]["caller_language"], "en")
        self.assertEqual(validate_settings({})["caller_language"], "zh")

    def test_translation_steps_use_german_for_variants_and_english_as_needed(self):
        self.assertEqual(translation_steps("de-at", "ja"), (("de", "en"), ("en", "ja")))
        self.assertEqual(translation_steps("en", "de-ch"), (("en", "de"),))
        self.assertEqual(translation_steps("de-ch", "de-at"), ())

    def test_cloud_voice_uses_regional_override_and_base_language_code(self):
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "voice-providers.ini"
            config.write_text(
                "[elevenlabs]\napi_key = sample\nvoice_de = german\nvoice_de_at = austrian\nvoice_ja = japanese\n",
                encoding="utf-8",
            )
            voice = load_cloud_voice("elevenlabs", config, languages=("de-at", "de-ch", "ja"))
        with patch("voice_providers.ElevenLabs") as client:
            stream = client.return_value.text_to_speech.stream
            for language, voice_id, model_code in (
                ("de-at", "austrian", "de"), ("de-ch", "german", "de"), ("ja", "japanese", "ja"),
            ):
                stream.return_value = iter((b"\x01\x02",))
                list(voice.chunks("Sample", language, Event()))
                self.assertEqual(stream.call_args.kwargs["voice_id"], voice_id)
                self.assertEqual(stream.call_args.kwargs["language_code"], model_code)

    def test_prepares_older_argos_archive_with_unversioned_directory(self):
        import airpods_translate as speech

        def download(url, destination, **_):
            self.assertTrue(url.endswith("translate-en_ja-1_1.argosmodel"))
            with zipfile.ZipFile(destination, "w") as archive:
                archive.writestr("en_ja/metadata.json", "{}")
                archive.writestr("en_ja/model/model.bin", b"model")
                archive.writestr("en_ja/sentencepiece.model", b"tokenizer")

        with tempfile.TemporaryDirectory() as directory, \
                patch.object(speech, "MODELS", Path(directory)), \
                patch.object(speech, "download", side_effect=download):
            path = speech.prepare_translation("en", "ja")
            self.assertEqual(path.name, "translate-en_ja-1_1")
            self.assertTrue((path / "model/model.bin").is_file())
