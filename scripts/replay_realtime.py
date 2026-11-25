"""Replay two WAV tracks to the OpenAI and optional Fish adapters without a live call."""

import argparse
import asyncio
import json
import wave
from contextlib import AsyncExitStack
from pathlib import Path
from time import perf_counter_ns

from call_audio import Resampler
from fish_realtime import FishSpeechSession
from realtime_call import synthesize_captions
from realtime_translation import FRAME_BYTES, FRAME_MS, RATE, TranslationSession


def read_wav(path):
    with wave.open(str(path), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
            raise ValueError(f"{path.name} must contain mono PCM16.")
        pcm = wav.readframes(wav.getnframes())
        return Resampler(wav.getframerate(), RATE).convert(pcm, final=True)


async def replay(sources, targets, output, key, voice_credentials):
    async with AsyncExitStack() as stack:
        sessions = [await stack.enter_async_context(TranslationSession(key, target)) for target in targets]
        voice = None
        if voice_credentials:
            voice = await stack.enter_async_context(FishSpeechSession(*voice_credentials, targets[0]))
        origin = perf_counter_ns()
        length = max(map(len, sources))
        events = [[], []]
        render = [bytearray(), bytearray()]
        captions = asyncio.Queue(maxsize=8)
        period = FRAME_MS / 1000

        def elapsed_ms():
            return round((perf_counter_ns() - origin) / 1e6, 1)

        def append_audio(route, pcm):
            sample = round(elapsed_ms() * RATE / 1000)
            preceding = len(render[route]) // 2
            if sample > preceding:
                render[route].extend(bytes(2 * (sample - preceding)))
            render[route].extend(pcm)
            events[route].append({"kind": "audio", "ms": elapsed_ms(), "frames": len(pcm) // 2})

        async def capture(route, session, pcm):
            clock = asyncio.get_running_loop()
            start = clock.time()
            for index, offset in enumerate(range(0, length + FRAME_BYTES * 5, FRAME_BYTES)):
                await asyncio.sleep(max(0, start + (index + 1) * period - clock.time()))
                await session.send(pcm[offset:offset + FRAME_BYTES].ljust(FRAME_BYTES, b"\0"))
                events[route].append({"kind": "input", "ms": elapsed_ms(), "sample": offset // 2})
            await session.end_input()

        async def listen(route, session):
            async for event in session.events():
                if event.kind == "audio" and (route != 0 or voice is None):
                    append_audio(route, event.value)
                elif event.kind == "translation":
                    events[route].append({"kind": "translation", "ms": elapsed_ms(),
                                          "provider_ms": event.elapsed_ms, "text": event.value})
                    if route == 0 and voice is not None:
                        await asyncio.wait_for(captions.put(event.value), .35)
            if route == 0 and voice is not None:
                await captions.put(None)

        async def fish():
            async for pcm in voice.audio():
                append_audio(0, pcm)

        async with asyncio.timeout(length / 2 / RATE + 15):
            async with asyncio.TaskGroup() as group:
                for route, session in enumerate(sessions):
                    group.create_task(capture(route, session, sources[route]))
                    group.create_task(listen(route, session))
                if voice is not None:
                    group.create_task(synthesize_captions(voice, captions))
                    group.create_task(fish())

    for index, name in enumerate(("to-caller", "to-listener")):
        with wave.open(str(output / f"{name}.wav"), "wb") as wav:
            wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
            wav.writeframes(render[index])
    trace = {"sample_rate": RATE, "layout": "software playback simulation", "events": events}
    (output / "trace.json").write_text(json.dumps(trace, ensure_ascii=False, indent=2), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--local", type=Path, required=True)
    parser.add_argument("--caller", type=Path, required=True)
    parser.add_argument("--local-language", default="en")
    parser.add_argument("--caller-language", default="pt")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fish-reference")
    args = parser.parse_args()
    from voice_providers import VoiceConfigError, provider_config
    fish = ""
    try:
        _, key, _ = provider_config("openai_live_translate")
        if args.fish_reference:
            _, fish, _ = provider_config("fish_audio")
    except VoiceConfigError as error:
        parser.error(str(error))
    sources = [read_wav(args.local), read_wav(args.caller)]
    if any(not pcm or len(pcm) > RATE * 2 * 60 for pcm in sources):
        parser.error("Use two nonempty fixtures of at most one minute each.")
    args.output.mkdir(parents=True, exist_ok=True)
    asyncio.run(replay(sources, [args.caller_language, args.local_language], args.output, key,
                       (fish, args.fish_reference) if args.fish_reference else None))


if __name__ == "__main__":
    main()
