"""Synthesize offline speech with installed Windows text-to-speech voices."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from io import BytesIO
import os
import wave

from languages import LANGUAGES


WINDOWS_LOCALES = {
    "en": ("en-US", "en-GB"),
    "zh": ("zh-CN", "zh-SG", "zh-TW", "zh-Hans", "zh-Hant"),
    "ar": ("ar-JO", "ar-SA", "ar-EG"),
    "de": ("de-DE",),
    "de-at": ("de-AT", "de-DE"),
    "de-ch": ("de-CH", "de-DE"),
    "ja": ("ja-JP",),
    "pt": ("pt-BR", "pt-PT"),
    "ru": ("ru-RU",),
}
RPC_E_CHANGED_MODE = -2147417850


class WindowsVoiceUnavailable(RuntimeError):
    def __init__(self, language):
        super().__init__(f"Add a voice for {LANGUAGES[language].name} in Windows Speech settings to use offline speech.")


@dataclass(frozen=True)
class WindowsVoice:
    language: str
    voice_id: str


def select_voice(language, voices):
    locales = WINDOWS_LOCALES[language]
    for locale in locales:
        for voice in voices:
            if voice.language.lower() == locale.lower():
                return voice
    # A Cantonese voice cannot substitute for Mandarin.
    if language == "zh":
        return None
    family = locales[0].split("-", 1)[0]
    return next((voice for voice in voices if voice.language.lower().split("-", 1)[0] == family), None)


def with_synthesizer(operation, *args):
    from winrt.runtime import ApartmentType, init_apartment, uninit_apartment
    from winrt.windows.media.speechsynthesis import SpeechSynthesizer

    try:
        init_apartment(ApartmentType.MULTI_THREADED)
    except OSError as error:
        if error.winerror != RPC_E_CHANGED_MODE:
            raise
        # PortAudio can initialize the calling thread as a single-threaded COM apartment.
        with ThreadPoolExecutor(max_workers=1) as worker:
            return worker.submit(with_synthesizer, operation, *args).result()
    try:
        return operation(SpeechSynthesizer, *args)
    finally:
        uninit_apartment()


def installed_languages():
    def matching_languages(synth):
        voices = tuple(synth.all_voices)
        return {language for language in LANGUAGES if select_voice(language, voices) is not None}

    return with_synthesizer(matching_languages)


def prepare_windows_voice(language):
    def choose(synth):
        voice = select_voice(language, tuple(synth.all_voices))
        if voice is None:
            raise WindowsVoiceUnavailable(language)
        return WindowsVoice(language, voice.id)

    return with_synthesizer(choose)


def synthesize_windows(text, voice):
    from winrt.windows.storage.streams import DataReader

    def render(factory):
        voices = tuple(factory.all_voices)
        selected = next((item for item in voices if item.id == voice.voice_id), None)
        if selected is None:
            selected = select_voice(voice.language, voices)
        if selected is None:
            raise WindowsVoiceUnavailable(voice.language)
        with factory() as synth:
            synth.voice = selected
            with synth.synthesize_text_to_stream_async(text).get() as stream:
                with DataReader(stream.get_input_stream_at(0)) as reader:
                    length = reader.load_async(stream.size).get()
                    raw = bytearray(length)
                    reader.read_bytes(raw)
                    return raw

    raw = with_synthesizer(render)
    with wave.open(BytesIO(raw), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
            raise RuntimeError("Windows returned an unsupported speech audio format.")
        return wav.readframes(wav.getnframes()), wav.getframerate()


def open_voice_settings():
    os.startfile("ms-settings:speech")
