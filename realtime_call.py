"""Run two independent translation legs over the existing WhatsApp devices."""

import asyncio
from contextlib import AsyncExitStack, suppress
from time import perf_counter_ns

from call_audio import DEVICE_RATE, CallAudio, EchoCancellation, Resampler
from fish_realtime import FishSpeechError, FishSpeechSession
from realtime_translation import (
    FRAME_BYTES, RATE, PcmPacer, TranslatedClauses, TranslationError, TranslationSession, synthesize_captions,
)


class AudioLag(RuntimeError):
    pass


async def interpret(capture, output, translation, *, voice=None, process_capture=None,
                    observe=lambda *_: None):
    """Move PCM continuously in parallel with translated output and captions."""
    generation = output.generation
    to_provider = Resampler(DEVICE_RATE, RATE)
    to_device = Resampler(RATE, DEVICE_RATE)
    captions = asyncio.Queue(maxsize=8)
    pacer = PcmPacer(DEVICE_RATE)

    async def send_capture():
        pending = bytearray()
        dropped = capture.dropped
        while True:
            if capture.dropped != dropped:
                raise AudioLag("Audio capture fell behind.")
            frame = capture.pop()
            if frame is None:
                await asyncio.sleep(.005)
                continue
            pcm = process_capture(frame) if process_capture is not None else frame.pcm
            pending.extend(to_provider.convert(pcm))
            if len(pending) >= FRAME_BYTES:
                block = bytes(pending[:FRAME_BYTES])
                del pending[:FRAME_BYTES]
                await asyncio.wait_for(translation.send(block), .4)
                observe("sent", frame.sample, perf_counter_ns())

    async def submit(pcm):
        if not output.enqueue(generation, pcm):
            raise AudioLag("Translated audio could not stay current.")
        observe("received", len(pcm) // 2, perf_counter_ns())

    async def play(pcm):
        converted = to_device.convert(pcm)
        if converted:
            await pacer.write(converted, submit)

    async def receive_translation():
        async for event in translation.events():
            if event.kind == "audio" and voice is None:
                await play(event.value)
            elif event.kind == "translation":
                observe("caption", event.value, perf_counter_ns())
                if voice is not None:
                    await asyncio.wait_for(captions.put(event.value), .35)
            elif event.kind == "source":
                observe("source", event.value, perf_counter_ns())

    async def receive_voice():
        async for pcm in voice.audio():
            await play(pcm)

    jobs = [asyncio.create_task(send_capture()), asyncio.create_task(receive_translation())]
    if voice is not None:
        jobs.append(asyncio.create_task(receive_voice()))
        jobs.append(asyncio.create_task(synthesize_captions(voice, captions)))
    try:
        done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        for job in done:
            job.result()
        raise TranslationError("A realtime audio stream stopped.")
    finally:
        output.reset()
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)


async def _run_leg(capture, output, target, key, *, voice_credentials=None,
                   process_capture=None, ready, observe, status, voice_factory=None, source_transcript=False):
    failures = 0
    while True:
        started = asyncio.get_running_loop().time()
        try:
            async with AsyncExitStack() as stack:
                session = await stack.enter_async_context(TranslationSession(key, target, source_transcript=source_transcript))
                voice = None
                if voice_factory is not None:
                    voice = await stack.enter_async_context(voice_factory(target))
                elif voice_credentials is not None:
                    fish_key, reference = voice_credentials
                    voice = await stack.enter_async_context(FishSpeechSession(fish_key, reference, target))
                capture.clear()
                ready.set()
                status("listening")
                try:
                    await interpret(capture, output, session, voice=voice,
                                    process_capture=process_capture, observe=observe)
                except asyncio.CancelledError:
                    with suppress(TimeoutError, TranslationError, FishSpeechError):
                        async with asyncio.timeout(.75):
                            if voice is not None:
                                await voice.end_input()
                            await session.finish()
                    raise
        except (TimeoutError, AudioLag, TranslationError, FishSpeechError) as error:
            ready.clear()
            output.reset()
            capture.clear()
            status("reconnecting")
            uptime = asyncio.get_running_loop().time() - started
            failures = 1 if uptime > 20 else failures + 1
            if failures >= 3:
                raise RuntimeError(f"The {target} route failed after three attempts. {error}") from None
            await asyncio.sleep(.25 * failures)


async def run_realtime_call(routes, local_language, remote_language, key, *,
                            voice_credentials=None, status=print, observe=lambda *_: None,
                            stopped=None, mic_allowed=lambda _: True, voice_factory=None, source_transcript=False):
    """Opt-in development entry point. There is no raw-audio passthrough."""
    with CallAudio(routes) as audio:
        echo = EchoCancellation(audio.reference)

        def local(frame):
            pcm, audio.headphone_gain = echo.process(frame)
            return pcm if mic_allowed(frame.at_ns / 1e9) else bytes(len(pcm))

        incoming_ready = asyncio.Event()
        outgoing_ready = asyncio.Event()
        args = (
            ("To caller", audio.microphone, audio.to_caller, remote_language,
             outgoing_ready, voice_credentials, local),
            ("You hear", audio.caller, audio.headphones, local_language,
             incoming_ready, None, None),
        )

        def start(route, capture, output, target, ready, voice, clean):
            return asyncio.create_task(_run_leg(
                capture, output, target, key, voice_credentials=voice, process_capture=clean,
                ready=ready, observe=lambda event, value, stamp: observe(route, event, value, stamp),
                status=lambda state: status(f"{route}: {state}"),
                voice_factory=voice_factory if route == 'To caller' else None,
                source_transcript=source_transcript))

        workers = [start(*leg) for leg in args]
        announced = False
        try:
            while audio.active:
                if stopped is not None and stopped.is_set():
                    return
                for worker in workers:
                    if worker.done():
                        worker.result()
                if not announced and incoming_ready.is_set() and outgoing_ready.is_set():
                    status("READY. Both directions are streaming.")
                    announced = True
                elif announced and not (incoming_ready.is_set() and outgoing_ready.is_set()):
                    announced = False
                await asyncio.sleep(.05)
            raise RuntimeError("A Windows call audio stream stopped unexpectedly.")
        finally:
            audio.to_caller.reset()
            audio.headphones.reset()
            for worker in workers:
                worker.cancel()
            await asyncio.gather(*workers, return_exceptions=True)
