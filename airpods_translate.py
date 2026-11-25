"""Dub spoken phrases through AirPods and WhatsApp Desktop on this PC."""

import argparse
import io
import json
import os
import sys
import tempfile
import wave
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from importlib.util import find_spec
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Event
from time import perf_counter
from urllib.request import urlopen

import ctranslate2
import numpy as np
import sentencepiece
import sherpa_onnx
import sounddevice as sd
from faster_whisper import WhisperModel

from airpods_bench import find_endpoint
from languages import LANGUAGES, translation_steps
import windows_voice

MODELS = (Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Pi-lingual" / "models"
          if getattr(sys, "frozen", False) else Path(__file__).resolve().parent / ".models")
BUNDLED_MODELS = Path(__file__).resolve().with_name("starter-models")
WHISPER_FILES = ("config.json", "tokenizer.json", "vocabulary.txt", "model.bin")
WHISPER_REVISIONS = {"base": "ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
                     "small": "536b0662742c02347bc0e980a01041f333bce120"}
MANDARIN_VOICE = "vits-zh-aishell3"
MANDARIN_MODEL = "vits-aishell3.int8.onnx"
MANDARIN_RULES = ("phone.fst", "date.fst", "number.fst", "new_heteronym.fst")
SHERPA_RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download"
INPUT_RATE = 16_000
ARGOS_VERSIONS = {"ar": "1_0", "de": "1_3", "ja": "1_1", "pt": "1_9",
                  "ru": "1_9", "zh": "1_9"}
PIPER_VOICES = {
    "ar": "ar/ar_JO/kareem/low/ar_JO-kareem-low.onnx",
    "de": "de/de_DE/thorsten/low/de_DE-thorsten-low.onnx",
    "en": "en/en_US/lessac/low/en_US-lessac-low.onnx",
    "ja": "ja/ja_JP/hi_fi_captain/medium/ja_JP-hi_fi_captain-medium.onnx",
    "pt": "pt/pt_BR/faber/medium/pt_BR-faber-medium.onnx",
    "ru": "ru/ru_RU/irina/medium/ru_RU-irina-medium.onnx",
}


def download(url, destination, *, progress=None):
    if destination.is_file() and destination.stat().st_size:
        return
    print(f"Downloading {destination.name}…", flush=True)
    partial = destination.with_suffix(destination.suffix + ".part")
    try:
        with urlopen(url, timeout=45) as response, partial.open("wb") as output:
            length = response.headers.get("Content-Length", "")
            total = int(length) if length.isdecimal() else None
            transferred = 0
            last_update = 0
            while chunk := response.read1(256 * 1024):
                output.write(chunk)
                transferred += len(chunk)
                now = perf_counter()
                if progress and now - last_update >= 1:
                    progress(transferred, total)
                    last_update = now
            if not transferred or (total is not None and transferred != total):
                raise OSError(f"Incomplete model download: {destination.name}")
        partial.replace(destination)
    finally:
        partial.unlink(missing_ok=True)


def prepare_recognizer(model="base", *, progress=None):
    bundled = BUNDLED_MODELS / f"whisper-{model}"
    whisper = MODELS / f"whisper-{model}"
    if all((bundled / name).is_file() for name in WHISPER_FILES):
        return bundled
    whisper.mkdir(parents=True, exist_ok=True)
    revision = WHISPER_REVISIONS[model]
    root = f"https://huggingface.co/Systran/faster-whisper-{model}/resolve/{revision}"
    for name in WHISPER_FILES:
        download(f"{root}/{name}?download=true", whisper / name, progress=progress)
    return whisper


def vad_path():
    bundled = BUNDLED_MODELS / "silero_vad.onnx"
    return bundled if bundled.is_file() else MODELS / bundled.name


def prepare_vad(*, progress=None):
    model = vad_path()
    if not model.is_file():
        MODELS.mkdir(parents=True, exist_ok=True)
        download(f"{SHERPA_RELEASES}/asr-models/{model.name}", model, progress=progress)


def prepare_translation(source, target, *, progress=None):
    version = ARGOS_VERSIONS[target if source == "en" else source]
    direction = f"{source}_{target}"
    package = f"translate-{direction}-{version}"
    bundled = BUNDLED_MODELS / package
    if (bundled / "model/model.bin").is_file():
        return bundled
    translation = MODELS / package
    if not translation.is_dir():
        MODELS.mkdir(parents=True, exist_ok=True)
        archive = MODELS / f"{package}.argosmodel"
        download(f"https://data.argosopentech.com/argospm/v1/{archive.name}", archive,
                 progress=progress)
        with tempfile.TemporaryDirectory(dir=MODELS) as directory:
            temporary = Path(directory)
            try:
                with zipfile.ZipFile(archive) as model_zip:
                    model_zip.extractall(temporary)
                archive_root = direction if version in ("1_0", "1_1") else package
                (temporary / archive_root).replace(translation)
            finally:
                archive.unlink(missing_ok=True)
    return translation


def uses_windows_voices():
    return getattr(sys, "frozen", False) or Path(__file__).with_name("customer-config.json").is_file()


def prepare_voice(language, *, prefer_cached=False, progress=None):
    if uses_windows_voices():
        return windows_voice.prepare_windows_voice(language)
    target = LANGUAGES[language].model_code
    MODELS.mkdir(parents=True, exist_ok=True)
    if target == "zh":
        voice = MODELS / MANDARIN_VOICE
        files = (MANDARIN_MODEL, "lexicon.txt", "tokens.txt", *MANDARIN_RULES)
        if not all((voice / name).is_file() for name in files):
            cached_voice = MODELS / "zh_CN-huayan-x_low.onnx"
            if (prefer_cached and cached_voice.is_file()
                    and cached_voice.with_suffix(".onnx.json").is_file()):
                voice = cached_voice
                print("Using the previous Mandarin voice while the new voice is unavailable.",
                      flush=True)
            else:
                print("Downloading the offline Mandarin voice…", flush=True)
                voice.mkdir(parents=True, exist_ok=True)
                root = "https://huggingface.co/csukuangfj/vits-zh-aishell3/resolve/e3e808e"
                for name in files:
                    download(f"{root}/{name}?download=true", voice / name, progress=progress)
    else:
        if target == "ja" and find_spec("pyopenjtalk") is None:
            raise RuntimeError("Install the updated requirements.txt to use the offline Japanese voice.")
        model_file = PIPER_VOICES[target]
        voice = MODELS / model_file.rsplit("/", 1)[-1]
        url = f"https://huggingface.co/rhasspy/piper-voices/resolve/main/{model_file}"
        download(url, voice, progress=progress)
        download(f"{url}.json", voice.with_suffix(".onnx.json"), progress=progress)
    return voice


def prepare(target, *, prefer_cached=False, whisper_model="base", include_voice=True):
    whisper = prepare_recognizer(whisper_model)
    source = "en" if target == "zh" else "zh"
    translation = prepare_translation(source, target)
    prepare_vad()
    voice = prepare_voice(target, prefer_cached=prefer_cached) if include_voice else None
    return whisper, translation, voice


def load_translation(model_path):
    tokenizer = sentencepiece.SentencePieceProcessor(
        model_file=str(model_path / "sentencepiece.model"),
    )
    model = ctranslate2.Translator(str(model_path / "model"), device="cpu",
                                  compute_type="int8", intra_threads=2)
    metadata = json.loads((model_path / "metadata.json").read_text(encoding="utf-8"))
    return tokenizer, model, metadata.get("target_prefix")


def translate_text(text, tokenizer, model, prefix):
    translated = model.translate_batch(
        [tokenizer.encode(text, out_type=str)],
        target_prefix=[[prefix]] if prefix else None,
        replace_unknowns=True,
    )[0].hypotheses[0]
    return tokenizer.decode(translated).removeprefix(prefix or "").replace("▁", " ").strip()


def load_translator(source, target, *, progress=None):
    models = [load_translation(prepare_translation(*pair, progress=progress))
              for pair in translation_steps(source, target)]

    def translate(text):
        for model in models:
            if not text:
                break
            text = translate_text(text, *model)
        return text

    return translate


def load_voice(path):
    if isinstance(path, windows_voice.WindowsVoice):
        return path
    if path.is_file():
        from piper import PiperVoice

        return PiperVoice.load(path)
    config = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            vits=sherpa_onnx.OfflineTtsVitsModelConfig(
                model=str(path / MANDARIN_MODEL),
                lexicon=str(path / "lexicon.txt"),
                tokens=str(path / "tokens.txt"),
            ),
            num_threads=2,
        ),
        rule_fsts=",".join(str(path / rule) for rule in MANDARIN_RULES),
    )
    if not config.validate():
        raise RuntimeError("The Mandarin voice model is incomplete.")
    return sherpa_onnx.OfflineTts(config)


def synthesize(text, voice):
    if isinstance(voice, windows_voice.WindowsVoice):
        return windows_voice.synthesize_windows(text, voice)
    if isinstance(voice, sherpa_onnx.OfflineTts):
        config = sherpa_onnx.GenerationConfig()
        config.sid = 21
        config.speed = 0.85
        audio = voice.generate(text, config)
        samples = np.clip(audio.samples, -1.0, 1.0)
        return (samples * 32767).astype("<i2").tobytes(), audio.sample_rate
    from piper import SynthesisConfig

    audio = io.BytesIO()
    with wave.open(audio, "wb") as output:
        voice.synthesize_wav(text, output, syn_config=SynthesisConfig(length_scale=1.35))
    audio.seek(0)
    with wave.open(audio, "rb") as output:
        return output.readframes(output.getnframes()), output.getframerate()


def make_vad(seconds, pause):
    config = sherpa_onnx.VadModelConfig()
    config.silero_vad.model = str(vad_path())
    config.silero_vad.min_speech_duration = 0.18
    config.silero_vad.min_silence_duration = pause
    config.silero_vad.max_speech_duration = seconds
    config.sample_rate = INPUT_RATE
    config.num_threads = 1
    vad = sherpa_onnx.VoiceActivityDetector(config, buffer_size_in_seconds=seconds + 2)
    return vad, config.silero_vad.window_size


def load_denoiser():
    path = MODELS / "gtcrn_simple.onnx"
    download(f"{SHERPA_RELEASES}/speech-enhancement-models/{path.name}", path)
    config = sherpa_onnx.OfflineSpeechDenoiserConfig(
        model=sherpa_onnx.OfflineSpeechDenoiserModelConfig(
            gtcrn=sherpa_onnx.OfflineSpeechDenoiserGtcrnModelConfig(model=str(path)),
            num_threads=1,
        ),
    )
    if not config.validate():
        raise RuntimeError("The microphone noise reduction model is incomplete.")
    return sherpa_onnx.OfflineSpeechDenoiser(config)


def open_input(device, settings):
    return sd.RawInputStream(device=device, samplerate=INPUT_RATE, channels=1,
                             dtype="int16", extra_settings=settings)


def read_audio(stream, window):
    pcm, overflow = stream.read(window)
    if overflow:
        raise RuntimeError("Windows dropped input audio. Check the audio device and try again.")
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768


def record_phrase(mic, settings, vad, window, seconds):
    vad.reset()
    chunks = []
    with open_input(mic, settings) as stream:
        print("Speak naturally, then pause.", flush=True)
        for _ in range(INPUT_RATE * seconds // window):
            samples = read_audio(stream, window)
            chunks.append(samples)
            vad.accept_waveform(samples)
            if not vad.empty():
                break
    vad.flush()
    if vad.empty():
        return np.empty(0, dtype=np.float32)

    # Include a small amount of audio before the detected onset.
    phrase = vad.front
    start = max(0, phrase.start - INPUT_RATE // 8)
    end = phrase.start + len(phrase.samples)
    return np.concatenate(chunks)[start:end]


def microphone_phrases(device, settings, vad, window, seconds, repeat):
    while True:
        input("Press Enter to speak through the AirPods (Ctrl+C to quit).")
        samples = record_phrase(device, settings, vad, window, seconds)
        yield samples, perf_counter()
        if not repeat:
            return


def incoming_phrases(device, settings, vad, window, seconds):
    pending = Queue(maxsize=3)
    stopped = Event()

    def capture():
        with open_input(device, settings) as stream:
            print("Listening for the WhatsApp caller (Ctrl+C to quit).", flush=True)
            active_frames = 0
            while not stopped.is_set():
                vad.accept_waveform(read_audio(stream, window))
                active_frames = active_frames + window if vad.is_speech_detected() else 0
                if active_frames >= INPUT_RATE * seconds:
                    vad.flush()
                    active_frames = 0
                while not vad.empty():
                    phrase = np.array(vad.front.samples, dtype=np.float32, copy=True)
                    vad.pop()
                    entry = phrase, perf_counter()
                    try:
                        pending.put_nowait(entry)
                    except Full:
                        try:
                            pending.get_nowait()
                        except Empty:
                            pass
                        else:
                            print("Incoming dubbing fell behind and skipped an older phrase.", flush=True)
                        pending.put_nowait(entry)

    with ThreadPoolExecutor(max_workers=1) as pool:
        reader = pool.submit(capture)
        try:
            while True:
                try:
                    entry = pending.get(timeout=0.25)
                except Empty:
                    if reader.done():
                        reader.result()
                        return
                    continue
                yield entry
        finally:
            stopped.set()


def recognize(samples, recognizer, language):
    segments, _ = recognizer.transcribe(samples, language=LANGUAGES[language].model_code, beam_size=3,
                                        temperature=0.0, condition_on_previous_text=False)
    return " ".join(segment.text.strip() for segment in segments).strip()


def main():
    for output in (sys.stdout, sys.stderr):
        if hasattr(output, 'reconfigure'):
            output.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--to", choices=("zh", "en"), required=True,
                        help="Output language (zh for Mandarin, en for English).")
    parser.add_argument("--seconds", type=int, metavar="2–25",
                        help="Maximum seconds per phrase (default 20 outgoing, 12 incoming).")
    parser.add_argument("--pause", type=float, metavar="SECONDS",
                        help="Silence that ends a phrase (default 0.9 outgoing, 0.7 incoming).")
    parser.add_argument("--prepare", action="store_true", help="Download models without recording.")
    route = parser.add_mutually_exclusive_group()
    route.add_argument("--send-to-whatsapp", action="store_true",
                       help="Play translated speech into VB-CABLE for WhatsApp Desktop.")
    route.add_argument("--from-whatsapp", action="store_true",
                       help="Continuously translate WhatsApp audio from VB-CABLE into the AirPods.")
    parser.add_argument("--repeat", action="store_true",
                        help="Keep models loaded for multiple phrases. Press Ctrl+C to quit.")
    parser.add_argument("--denoise", action="store_true",
                        help="Reduce microphone background noise locally before recognition.")
    args = parser.parse_args()
    seconds = args.seconds if args.seconds is not None else (12 if args.from_whatsapp else 20)
    pause = args.pause if args.pause is not None else (0.7 if args.from_whatsapp else 0.9)
    if not 2 <= seconds <= 25:
        parser.error("--seconds must be between 2 and 25.")
    if not 0.3 <= pause <= 3:
        parser.error("--pause must be between 0.3 and 3 seconds.")

    try:
        whisper, translation, voice_path = prepare(args.to, prefer_cached=not args.prepare)
        denoiser = load_denoiser() if args.denoise else None
        if args.prepare:
            print("Models ready.")
            return 0

        input_name = "CABLE Output" if args.from_whatsapp else "AirPods"
        mic, input_device = find_endpoint("input", input_name)
        destination = "CABLE Input" if args.send_to_whatsapp else "AirPods"
        speaker, endpoint = find_endpoint("output", destination)
        settings = sd.WasapiSettings(auto_convert=True)
        print(f"Listening to {input_device['name']}.", flush=True)
        print(f"Translated speech will play through {endpoint['name']}.", flush=True)
        print("Loading offline models…", flush=True)
        recognizer = WhisperModel(str(whisper), device="cpu", compute_type="int8", cpu_threads=4)
        translation_models = load_translation(translation)
        voice = load_voice(voice_path)
        vad, window = make_vad(seconds, pause)
        source = "en" if args.to == "zh" else "zh"

        phrases = (
            incoming_phrases(mic, settings, vad, window, seconds) if args.from_whatsapp
            else microphone_phrases(mic, settings, vad, window, seconds, args.repeat)
        )
        with closing(phrases):
            return dub_phrases(phrases, recognizer, translation_models, voice, denoiser,
                               source, speaker, settings, args)
    except (RuntimeError, OSError, ValueError, sd.PortAudioError) as error:
        print(f"Translation test failed: {error}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        return 0


def dub_phrases(phrases, recognizer, translation_models, voice, denoiser,
                source, speaker, settings, args):
    for samples, captured_at in phrases:
        processing_started_at = perf_counter()
        if denoiser is not None and samples.size:
            samples = np.asarray(denoiser(samples, INPUT_RATE).samples, dtype=np.float32)
        decode_started_at = perf_counter()
        spoken = recognize(samples, recognizer, source) if samples.size else ""
        if not spoken:
            print("No speech was recognized.", flush=True)
            if args.repeat or args.from_whatsapp:
                continue
            return 1
        recognized_at = perf_counter()
        translated = translate_text(spoken, *translation_models)
        translated_at = perf_counter()
        if not translated:
            raise RuntimeError("The model returned an empty translation.")
        print(f"Heard: {spoken}\nTranslation: {translated}", flush=True)
        audio, rate = synthesize(translated, voice)
        synthesized_at = perf_counter()
        if not audio:
            raise RuntimeError("The voice model returned no audio.")

        with sd.RawOutputStream(device=speaker, samplerate=rate, channels=1,
                                dtype="int16", extra_settings=settings) as stream:
            lead_ms = 100 if args.send_to_whatsapp else 350
            stream.write(bytes(rate * 2 * lead_ms // 1000))
            queued_at = perf_counter()
            stream.write(audio)
            stream.write(bytes(rate * 2 * 150 // 1000))
        timings = []
        if denoiser is not None:
            timings.append(f"cleanup {decode_started_at - processing_started_at:.2f}s")
        if args.from_whatsapp:
            timings.append(f"queue {processing_started_at - captured_at:.2f}s")
        timings.extend([
            f"recognition {recognized_at - decode_started_at:.2f}s",
            f"translation {translated_at - recognized_at:.2f}s",
            f"voice {synthesized_at - translated_at:.2f}s",
            f"audio output {queued_at - synthesized_at:.2f}s",
        ])
        print(f"Audio queued {queued_at - captured_at:.2f}s after capture "
              f"({', '.join(timings)}).", flush=True)
    return 0


if __name__ == "__main__":
    from airpods_call import single_session
    try:
        with single_session():
            sys.exit(main())
    except (RuntimeError, OSError) as error:
        print(f"Translation stopped: {error}", file=sys.stderr)
        sys.exit(1)
