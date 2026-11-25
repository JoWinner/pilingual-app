import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import patch

import airpods_translate as speech
from languages import LANGUAGES


class WindowsVoiceTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "Windows speech requires Windows")
    def test_windows_voice_inventory_from_an_existing_sta_thread(self):
        from winrt.runtime import ApartmentType, init_apartment, uninit_apartment
        from windows_voice import installed_languages

        def inventory_from_sta():
            init_apartment(ApartmentType.SINGLE_THREADED)
            try:
                return installed_languages()
            finally:
                uninit_apartment()

        with ThreadPoolExecutor(max_workers=1) as worker:
            self.assertIsInstance(worker.submit(inventory_from_sta).result(timeout=5), set)

    def test_locale_preferences_cover_every_language_choice(self):
        from windows_voice import WINDOWS_LOCALES, select_voice

        self.assertEqual(WINDOWS_LOCALES.keys(), LANGUAGES.keys())
        voices = tuple(SimpleNamespace(language=tag) for tag in (
            "de-DE", "de-AT", "zh-HK", "zh-CN", "pt-PT", "pt-BR", "ar-EG", "ja-JP", "ru-RU", "en-GB",
        ))
        for language, expected in {
            "en": "en-GB", "zh": "zh-CN", "ar": "ar-EG", "de": "de-DE", "de-at": "de-AT", "de-ch": "de-DE",
            "ja": "ja-JP", "pt": "pt-BR", "ru": "ru-RU",
        }.items():
            with self.subTest(language=language):
                self.assertEqual(select_voice(language, voices).language, expected)
        self.assertIsNone(select_voice("zh", (SimpleNamespace(language="zh-HK"),)))

    def test_packaged_voice_uses_windows_synthesis_without_legacy_download(self):
        from windows_voice import WindowsVoice

        voice = WindowsVoice("ja", "system-voice-id")
        with patch("airpods_translate.uses_windows_voices", return_value=True), \
                patch("windows_voice.prepare_windows_voice", return_value=voice) as prepare, \
                patch("windows_voice.synthesize_windows", return_value=(b"\0\0", 16_000)) as synthesize, \
                patch("airpods_translate.download") as download:
            self.assertEqual(speech.synthesize("こんにちは", speech.load_voice(speech.prepare_voice("ja"))),
                             (b"\0\0", 16_000))
            prepare.assert_called_once_with("ja")
            synthesize.assert_called_once_with("こんにちは", voice)
            download.assert_not_called()
