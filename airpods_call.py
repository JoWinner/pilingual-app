"""Continuous English/Mandarin WhatsApp dubbing with two isolated virtual cables."""

import argparse
import asyncio
import ctypes
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager, nullcontext
from dataclasses import dataclass
from itertools import chain
from queue import Empty, Full, Queue
from threading import Event, Lock
from time import perf_counter
from uuid import uuid4

import numpy as np
import sounddevice as sd
from faster_whisper import WhisperModel

from airpods_bench import find_endpoint
from airpods_translate import (
    INPUT_RATE, load_denoiser, load_translator, load_voice, make_vad,
    open_input, prepare, prepare_recognizer, prepare_vad, prepare_voice, read_audio, recognize,
    synthesize,
)
from languages import LANGUAGES, default_caller
from voice_providers import PCM_RATE, VoiceError


def ignore_event(kind, **details):
    pass


def allow_audio(captured_at):
    return True


def model_progress(emit, stopped, area, label):
    emit('preparing', area=area, message=f'Preparing {label}. First use may download files.')

    def progress(received, total):
        if stopped.is_set():
            raise InterruptedError('Model setup cancelled.')
        amount = f'{received * 100 // total}%' if total else f'{received / 1024**2:.1f} MB'
        emit('preparing', area=area, message=f'Downloading {label}… {amount}', transient=True)

    return progress


@dataclass(frozen=True)
class Routes:
    microphone: int
    to_caller: int
    from_caller: int
    headphones: int


def select_routes():
    mic, _ = find_endpoint('input', 'AirPods')
    phones, _ = find_endpoint('output', 'AirPods')
    send, _ = find_endpoint('output', 'CABLE Input')
    find_endpoint('input', 'CABLE Output')
    try:
        receive, capture = find_endpoint('input', 'Hi-Fi Cable Output')
        _, render = find_endpoint('output', 'Hi-Fi Cable Input')
    except RuntimeError as error:
        raise RuntimeError(
            'Two-way mode needs the free VB-Audio Hi-Fi Cable as a second audio path. '
            'Install it with Install-Second-Cable.ps1, reboot if requested, then retry. '
            'The original VB-CABLE remains the outgoing path.'
        ) from error
    if capture['default_samplerate'] != render['default_samplerate']:
        raise RuntimeError(
            'Hi-Fi Cable input and output must have the same Windows sample rate. '
            'Set both to 48000 Hz in Sound > More sound settings > '
            'Playback/Recording > Hi-Fi Cable > Properties > Advanced.'
        )
    if len({mic, phones, send, receive}) != 4:
        raise RuntimeError('Audio routes overlap. Refusing to start a feedback loop.')
    return Routes(mic, send, receive, phones)


@contextmanager
def single_session():
    """Prevent a second translator process from mixing into the active call."""
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    kernel.CreateMutexW.restype = ctypes.c_void_p
    kernel.CloseHandle.argtypes = [ctypes.c_void_p]
    kernel.CloseHandle.restype = ctypes.c_bool
    handle = kernel.CreateMutexW(None, False, 'Local\\PiLingualTranslator')
    error = ctypes.get_last_error()
    if not handle:
        raise ctypes.WinError(error)
    try:
        if error == 183:
            raise RuntimeError('Another translator is running. Stop it before starting another.')
        yield
    finally:
        kernel.CloseHandle(handle)


class PlaybackGuard:
    """Mute local capture during headphone playback and its acoustic tail."""
    def __init__(self):
        self.lock = Lock()
        self.playing = False
        self.until = 0.0

    def blocked(self):
        with self.lock:
            return self.playing or perf_counter() < self.until

    @contextmanager
    def hold(self):
        with self.lock:
            self.playing = True
        try:
            yield
        finally:
            with self.lock:
                self.until = perf_counter() + 0.35
                self.playing = False


class SpeechCapture:
    def __init__(self, device, seconds, pause, label, stopped, guard=None, *,
                 emit=ignore_event, allowed=allow_audio):
        self.device = device
        self.seconds = seconds
        self.label = label
        self.stopped = stopped
        self.guard = guard
        self.emit = emit
        self.allowed = allowed
        self.ready = Event()
        self.pending = Queue(maxsize=3)
        self.vad, self.window = make_vad(seconds, pause)
        self.active_frames = 0

    def feed(self, samples, *, suppressed=False, captured_at=None):
        if suppressed:
            self.vad.reset()
            self.active_frames = 0
            return
        self.vad.accept_waveform(samples)
        self.active_frames = (self.active_frames + len(samples)
                              if self.vad.is_speech_detected() else 0)
        if self.active_frames >= INPUT_RATE * self.seconds:
            self.vad.flush()
            self.active_frames = 0
        while not self.vad.empty():
            phrase = np.array(self.vad.front.samples, dtype=np.float32, copy=True)
            self.vad.pop()
            entry = phrase, perf_counter() if captured_at is None else captured_at
            try:
                self.pending.put_nowait(entry)
            except Full:
                try:
                    self.pending.get_nowait()
                except Empty:
                    pass
                else:
                    print(f'[{self.label}] Falling behind; skipped oldest waiting phrase.', flush=True)
                    self.emit('warning', route=self.label, message='Skipped oldest waiting phrase.')
                self.pending.put_nowait(entry)

    def run(self):
        settings = sd.WasapiSettings(auto_convert=True)
        with open_input(self.device, settings) as stream:
            self.ready.set()
            next_meter = 0
            previous_read = perf_counter()
            while not self.stopped.is_set():
                blocked = self.guard is not None and self.guard.blocked()
                read_started = perf_counter()
                samples = read_audio(stream, self.window)
                captured_at = perf_counter()
                blocked = (blocked or not self.allowed(previous_read) or not self.allowed(read_started)
                           or (self.guard is not None and self.guard.blocked()))
                self.feed(samples, suppressed=blocked, captured_at=captured_at)
                previous_read = read_started
                if self.emit is not ignore_event and perf_counter() >= next_meter:
                    level = 0.0 if blocked else float(np.sqrt(np.mean(samples ** 2)))
                    self.emit('level', route=self.label, level=level, suppressed=blocked)
                    next_meter = perf_counter() + 0.15


def play(audio, rate, device, stopped, guard=None, *, language='en'):
    """Keep cancellation responsive; keep guard held until Windows drains output."""
    settings = sd.WasapiSettings(auto_convert=True)
    with guard.hold() if guard else nullcontext():
        if guard:
            print(f'[You hear] Playing {LANGUAGES[language].name}; microphone paused to prevent echo.',
                  flush=True)
        try:
            with sd.RawOutputStream(device=device, samplerate=rate, channels=1,
                                    dtype='int16', extra_settings=settings) as stream:
                lead_ms = 350 if guard else 100
                stream.write(bytes(rate * 2 * lead_ms // 1000))
                started = perf_counter()
                chunks = audio
                if isinstance(audio, bytes):
                    size = rate * 2 // 10
                    chunks = (audio[offset:offset + size] for offset in range(0, len(audio), size))
                for chunk in chunks:
                    if stopped.is_set():
                        stream.abort()
                        return started
                    stream.write(chunk)
                if stopped.is_set():
                    stream.abort()
                    return started
                stream.write(bytes(rate * 2 * 150 // 1000))
            return started
        finally:
            if guard:
                print('[You hear] Playback ended; microphone resumes after echo tail.', flush=True)


def dub(capture, recognizer, translate, voice, source, target, destination, stopped,
        guard=None, denoiser=None, *, emit=ignore_event, cloud_voice=None, typed_pending=None,
        print_transcript=True):
    while not stopped.is_set():
        reply = None
        if typed_pending is not None:
            try:
                reply = typed_pending.get_nowait()
            except Empty:
                pass
        if reply is not None:
            phrase, spoken, captured_at = reply
            began = recognized_at = perf_counter()
        else:
            try:
                samples, captured_at = capture.pending.get(timeout=0.2)
            except Empty:
                continue
            if not capture.allowed(captured_at):
                continue
            began = perf_counter()
            if began - captured_at > 15:
                print(f'[{capture.label}] Skipped stale phrase (more than 15s waiting).', flush=True)
                emit('warning', route=capture.label, message='Skipped stale phrase (over 15 s waiting).')
                continue
            if denoiser:
                samples = np.asarray(denoiser(samples, INPUT_RATE).samples, dtype=np.float32)
            spoken = recognize(samples, recognizer, source)
            recognized_at = perf_counter()
            phrase = uuid4().hex
        if not spoken or stopped.is_set() or (reply is None and not capture.allowed(captured_at)):
            continue
        translated = translate(spoken)
        translated_at = perf_counter()
        if stopped.is_set() or (reply is None and not capture.allowed(captured_at)):
            continue
        emit('typed_translation' if reply is not None else 'phrase',
             phrase=phrase, route=capture.label, spoken=spoken,
             translation=translated, source=source, target=target)
        if not translated:
            print(f'[{capture.label}] Empty translation; skipping.', flush=True)
            emit('warning', phrase=phrase, route=capture.label, message='Translation was empty.')
            continue
        if print_transcript:
            print(f'[{capture.label}] {spoken}\n[{capture.label}] Dub: {translated}', flush=True)
        playback_options = {'language': target} if guard and target != 'en' else {}
        try:
            with ExitStack() as stack:
                if cloud_voice is None:
                    audio, rate = synthesize(translated, voice)
                    if not audio:
                        raise RuntimeError(f'{capture.label}: voice model returned no audio.')
                else:
                    chunks = stack.enter_context(closing(cloud_voice.chunks(translated, target, stopped)))
                    first_chunk = next(chunks, None)
                    if first_chunk is None:
                        return
                    audio, rate = chain((first_chunk,), chunks), PCM_RATE
                synthesized_at = perf_counter()
                if stopped.is_set():
                    return
                if reply is None and not capture.allowed(captured_at):
                    continue
                queued_at = play(audio, rate, destination, stopped, guard, **playback_options)
        except VoiceError as error:
            if stopped.is_set():
                return
            if error.fatal:
                raise
            emit('warning', phrase=phrase, route=capture.label, message=str(error))
            continue
        if not stopped.is_set():
            emit('playback', phrase=phrase, route=capture.label,
                 delay=round(queued_at - captured_at, 3), queue=round(began - captured_at, 3),
                 recognition=round(recognized_at - began, 3) if reply is None else None,
                 translation_time=round(translated_at - recognized_at, 3),
                 voice=round(synthesized_at - translated_at, 3),
                 voice_provider=cloud_voice.provider if cloud_voice else 'local')
        print(f'[{capture.label}] Audio queued {queued_at - captured_at:.2f}s after capture '
              f'(queue {began - captured_at:.2f}s, recognition/cleanup '
              f'{recognized_at - began:.2f}s, translation '
              f'{translated_at - recognized_at:.2f}s, voice '
              f'{synthesized_at - translated_at:.2f}s).', flush=True)


def run_call(routes, seconds=20, pause=0.9, denoise=False, *,
             language='en', caller_language=None, model='base', stopped=None, emit=ignore_event,
             mic_allowed=allow_audio, cloud_voice=None, typed_pending=None,
             outgoing_cloud=None, incoming_cloud=None, print_transcript=True):
    print('Loading both language directions...', flush=True)
    stopped = stopped if stopped is not None else Event()
    other = caller_language if caller_language is not None else default_caller(language)
    speech_progress = model_progress(emit, stopped, 'speech_models', 'speech recognition')
    whisper = prepare_recognizer(model, progress=speech_progress)
    if stopped.is_set():
        return
    prepare_vad(progress=speech_progress)
    recognizer = WhisperModel(str(whisper), device='cpu', compute_type='int8',
                              cpu_threads=2, num_workers=2)
    if stopped.is_set():
        return
    def language_progress(source, target):
        return model_progress(emit, stopped, 'language_models',
                              f'{LANGUAGES[source].name} to {LANGUAGES[target].name} translation')

    outgoing_translation = load_translator(language, other, progress=language_progress(language, other))
    if stopped.is_set():
        return
    incoming_translation = load_translator(other, language, progress=language_progress(other, language))
    if stopped.is_set():
        return
    outgoing_voice = None
    incoming_voice = None
    outgoing_cloud = outgoing_cloud or cloud_voice
    incoming_cloud = incoming_cloud or cloud_voice
    if outgoing_cloud is None:
        progress = model_progress(emit, stopped, 'offline_voice', f'the {LANGUAGES[other].name} offline voice')
        outgoing_voice = load_voice(prepare_voice(other, prefer_cached=True, progress=progress))
        if stopped.is_set():
            return
    if incoming_cloud is None:
        progress = model_progress(emit, stopped, 'offline_voice', f'the {LANGUAGES[language].name} offline voice')
        incoming_voice = load_voice(prepare_voice(language, prefer_cached=True, progress=progress))
    if stopped.is_set():
        return
    emit('preparing', message='Connecting the microphones…')
    denoiser = load_denoiser() if denoise else None
    guard = PlaybackGuard()
    local = SpeechCapture(routes.microphone, seconds, pause, 'To caller', stopped, guard,
                          emit=emit, allowed=mic_allowed)
    remote = SpeechCapture(routes.from_caller, seconds, pause, 'You hear', stopped, emit=emit)
    # Each direction has independent capture, translation state, and playback.
    with ThreadPoolExecutor(max_workers=4) as pool:
        jobs = [pool.submit(local.run), pool.submit(remote.run)]
        try:
            deadline = perf_counter() + 10
            while not (local.ready.is_set() and remote.ready.is_set()):
                if stopped.is_set():
                    return
                for job in jobs:
                    if job.done():
                        job.result()
                        raise RuntimeError('Audio capture stopped before startup.')
                if perf_counter() >= deadline:
                    raise RuntimeError('Timed out opening audio inputs.')
                stopped.wait(0.05)
            if stopped.is_set():
                return
            jobs.extend([
                pool.submit(dub, local, recognizer, outgoing_translation, outgoing_voice,
                            language, other, routes.to_caller, stopped, denoiser=denoiser, emit=emit,
                            cloud_voice=outgoing_cloud, typed_pending=typed_pending, print_transcript=print_transcript),
                pool.submit(dub, remote, recognizer, incoming_translation, incoming_voice,
                            other, language, routes.headphones, stopped, guard=guard, emit=emit,
                            cloud_voice=incoming_cloud, print_transcript=print_transcript),
            ])
            print('READY. Both directions are listening. Speak naturally and pause.\n'
                  'No Enter key or device switching. Ctrl+C stops both directions.\n'
                  f'Wait for the {LANGUAGES[language].name} playback to finish before replying.',
                  flush=True)
            emit('ready', message='Both directions are listening.')
            while not stopped.wait(0.2):
                for job in jobs:
                    if job.done():
                        job.result()
                        raise RuntimeError('A dubbing worker stopped unexpectedly.')
        finally:
            stopped.set()


def run_transcription(device, *, language, model, seconds, pause, denoise, stopped, emit,
                      mic_allowed=allow_audio):
    progress = model_progress(emit, stopped, 'speech_models', 'speech recognition')
    path = prepare_recognizer(model, progress=progress)
    if stopped.is_set():
        return
    prepare_vad(progress=progress)
    recognizer = WhisperModel(str(path), device='cpu', compute_type='int8', cpu_threads=2)
    if stopped.is_set():
        return
    emit('preparing', message='Connecting the microphone…')
    denoiser = load_denoiser() if denoise else None
    capture = SpeechCapture(device, seconds, pause, 'Microphone', stopped, emit=emit,
                            allowed=mic_allowed)
    with ThreadPoolExecutor(max_workers=1) as pool:
        job = pool.submit(capture.run)
        try:
            deadline = perf_counter() + 10
            while not capture.ready.wait(0.05):
                if stopped.is_set():
                    return
                if job.done():
                    job.result()
                if perf_counter() >= deadline:
                    raise RuntimeError('Timed out opening the microphone.')
            if stopped.is_set():
                return
            emit('ready', message='Listening to the AirPods microphone.')
            while not stopped.is_set():
                if job.done():
                    job.result()
                    raise RuntimeError('Microphone capture stopped unexpectedly.')
                try:
                    samples, captured_at = capture.pending.get(timeout=0.2)
                except Empty:
                    continue
                if not capture.allowed(captured_at):
                    continue
                if perf_counter() - captured_at > 15:
                    emit('warning', route=capture.label, message='Skipped stale phrase (over 15 s waiting).')
                    continue
                if denoiser:
                    samples = np.asarray(denoiser(samples, INPUT_RATE).samples, dtype=np.float32)
                spoken = recognize(samples, recognizer, language)
                if spoken and not stopped.is_set() and capture.allowed(captured_at):
                    emit('phrase', phrase=uuid4().hex, route=capture.label, spoken=spoken,
                         source=language)
        finally:
            stopped.set()


def check_audio(routes):
    """Open all four streams together with silence; no speech is recorded or sent."""
    settings = sd.WasapiSettings(auto_convert=True)
    with ExitStack() as stack:
        for device in (routes.microphone, routes.from_caller):
            stack.enter_context(open_input(device, settings))
        for device in (routes.to_caller, routes.headphones):
            stream = stack.enter_context(sd.RawOutputStream(
                device=device, samplerate=INPUT_RATE, channels=1,
                dtype='int16', extra_settings=settings))
            stream.write(bytes(INPUT_RATE // 10 * 2))
    print('All four audio streams opened together successfully.')


def main(argv=None):
    for output in (sys.stdout, sys.stderr):
        if hasattr(output, 'reconfigure'):
            output.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds', type=int, default=20, help='Maximum phrase length, 2–25 seconds.')
    parser.add_argument('--pause', type=float, default=0.9, help='Silence ending a phrase, 0.3–3 seconds.')
    parser.add_argument('--denoise', action='store_true', help='Clean local microphone noise offline.')
    parser.add_argument('--check', action='store_true', help='Check four streams with silence, then exit.')
    parser.add_argument('--prepare', action='store_true', help='Download both model sets, then exit.')
    parser.add_argument('--language', choices=LANGUAGES, default='en', help='Your speech language.')
    parser.add_argument('--caller-language', choices=LANGUAGES, help='The remote caller’s language.')
    parser.add_argument('--realtime', action='store_true',
                        help='Opt in to streaming call audio to OpenAI for development testing.')
    parser.add_argument('--fish-reference',
                        help='Use this approved Fish Audio voice for the outgoing realtime dub.')
    parser.add_argument('--relay-url', help='Use the authenticated realtime media relay.')
    parser.add_argument('--voice-id', default='standard', help='Select the voice on the media relay.')
    args = parser.parse_args(argv)
    if not 2 <= args.seconds <= 25 or not 0.3 <= args.pause <= 3:
        parser.error('Use --seconds 2–25 and --pause 0.3–3.')
    caller_language = args.caller_language or default_caller(args.language)
    if args.fish_reference and not args.realtime:
        parser.error('--fish-reference requires --realtime.')
    if args.relay_url and (not args.realtime or args.fish_reference):
        parser.error('--relay-url requires --realtime and uses --voice-id for clone selection.')
    if args.prepare and (args.realtime or args.check):
        parser.error('--prepare is for offline models and cannot be combined with --realtime or --check.')
    if args.realtime and not args.check:
        from realtime_translation import TARGETS
        targets = LANGUAGES[args.language].model_code, LANGUAGES[caller_language].model_code
        if any(target not in TARGETS for target in targets):
            parser.error('Both languages must be supported as realtime translation targets.')
        key = ''
        fish_key = ''
        if not args.relay_url:
            from voice_providers import VoiceConfigError, provider_config
            try:
                _, key, _ = provider_config('openai_live_translate')
                if args.fish_reference:
                    _, fish_key, _ = provider_config('fish_audio')
            except VoiceConfigError as error:
                parser.error(str(error))
        token = os.environ.get('PILINGUAL_DEVICE_TOKEN', '').strip() if args.relay_url else ''
        if args.relay_url and not token:
            parser.error('Set PILINGUAL_DEVICE_TOKEN when using --relay-url.')
    try:
        with single_session():
            if args.prepare:
                prepare(caller_language)
                prepare(args.language)
                print('Both model sets ready.')
                return 0
            routes = select_routes()
            print('Keep these WhatsApp settings for the whole call:\n'
                  '  Microphone: CABLE Output (VB-Audio Virtual Cable)\n'
                  '  Speaker:    Hi-Fi Cable Input (VB-Audio Hi-Fi Cable)\n'
                  f'{LANGUAGES[args.language].name} microphone -> {LANGUAGES[caller_language].name} dub -> caller\n'
                  f'{LANGUAGES[caller_language].name} caller -> {LANGUAGES[args.language].name} dub -> AirPods', flush=True)
            if args.check:
                check_audio(routes)
            elif args.relay_url:
                from realtime_client import run_relay_call
                asyncio.run(run_relay_call(routes, args.relay_url, token, *targets, voice_id=args.voice_id))
            elif args.realtime:
                from realtime_call import run_realtime_call
                voice = (fish_key, args.fish_reference) if args.fish_reference else None
                asyncio.run(run_realtime_call(routes, *targets, key, voice_credentials=voice, status=print))
            else:
                run_call(routes, args.seconds, args.pause, args.denoise,
                         language=args.language, caller_language=caller_language)
        return 0
    except KeyboardInterrupt:
        print('\nDubbing stopped.')
        return 0
    except (RuntimeError, OSError, ValueError, sd.PortAudioError) as error:
        print(f'Dubbing stopped: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
