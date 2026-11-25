"""Run both real offline pipelines with synthetic speech; never use audio hardware."""

import argparse
import json
import sys
import time
import wave
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

import numpy as np

import airpods_call as call
import airpods_translate as speech


SAMPLES = {
    'en': 'Where is the train station? I have a reservation under Lucy Park.',
    'pt': 'Estou na estação. A entrada fica do outro lado, perto da plataforma sete.',
    'zh': '你好，我的朋友。火车站在哪儿？',
}


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--caller-language', choices=('zh', 'pt'), default='zh')
    parser.add_argument('--trace', type=Path, help='Save synthetic input and render timing metadata as JSON.')
    parser.add_argument('--write-fixtures', type=Path, help='Write the two generated input WAV files.')
    parser.add_argument('--fixtures-only', action='store_true', help='Generate WAV fixtures without running the baseline.')
    parser.add_argument('--paced-output', action='store_true',
                        help='Simulate the legacy output stream’s lead, spoken duration and tail.')
    args = parser.parse_args()
    if args.fixtures_only and not args.write_fixtures:
        parser.error('--fixtures-only requires --write-fixtures.')
    fixtures = {}
    source_ends = {}
    for device, target in [(101, 'en'), (103, args.caller_language)]:
        path = speech.prepare_voice(target, prefer_cached=True)
        pcm, rate = speech.synthesize(SAMPLES[target], speech.load_voice(path))
        audio = np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768
        audio = np.interp(np.arange(int(len(audio) * 16000 / rate)) * rate / 16000,
                          np.arange(len(audio)), audio).astype(np.float32)
        fixtures[device] = (np.concatenate([
            np.zeros(4000), audio, np.zeros(24000),
        ]) * 32767).astype('<i2').tobytes()
        voiced = np.flatnonzero(np.abs(audio) > .007)
        source_ends[device] = (4000 + int(voiced[-1]) + 1) / 16000
    if args.write_fixtures:
        args.write_fixtures.mkdir(parents=True, exist_ok=True)
        for name, device in [('local', 101), ('caller', 103)]:
            with wave.open(str(args.write_fixtures / f'{name}.wav'), 'wb') as wav:
                wav.setparams((1, 2, 16_000, 0, 'NONE', 'not compressed'))
                wav.writeframes(fixtures[device])
    if args.fixtures_only:
        return

    started = {}
    class Input:
        def __init__(self, device):
            self.data = fixtures[device]
            self.offset = 0
            self.began = started[device] = time.perf_counter()

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def read(self, frames):
            if time.perf_counter() - self.began > 50:
                raise RuntimeError('Integration test timed out')
            scheduled = self.began + (self.offset // 2 + frames) / 16000
            time.sleep(max(0, scheduled - time.perf_counter()))
            chunk = self.data[self.offset:self.offset + frames * 2]
            self.offset += frames * 2
            return chunk.ljust(frames * 2, b'\0'), False

    results = {}
    timings = {}
    playback_events = []

    def output(audio, rate, device, stopped, guard=None, **_):
        assert device in (102, 104), device
        assert len(audio) > rate // 2
        assert np.max(np.abs(np.frombuffer(audio, dtype='<i2').astype(float))) > 100
        assert (guard is not None) == (device == 104)
        source = 101 if device == 102 else 103
        lead = (.35 if guard else .1) if args.paced_output else 0
        onset_samples = np.flatnonzero(np.abs(np.frombuffer(audio, dtype='<i2').astype(np.int32)) > 100)
        queued = time.perf_counter()
        onset = queued + lead + int(onset_samples[0]) / rate
        timings[device] = {
            'source': 'en' if source == 101 else args.caller_language,
            'target': args.caller_language if source == 101 else 'en',
            'source_end_to_simulated_render_ms': round((onset - started[source] - source_ends[source]) * 1000),
        }
        with guard.hold() if guard and args.paced_output else nullcontext():
            if args.paced_output:
                stopped.wait(lead + len(audio) / (rate * 2) + .15)
        results[device] = len(audio), rate
        if len(results) == 2:
            stopped.set()
        return queued + lead

    def events(kind, **detail):
        if kind == 'playback':
            playback_events.append(detail)

    with patch.object(call, 'open_input', side_effect=lambda device, settings: Input(device)), \
            patch.object(call, 'play', side_effect=output):
        call.run_call(call.Routes(101, 102, 103, 104), caller_language=args.caller_language, emit=events)
    assert set(results) == {102, 104}, results
    print('PASS: both real model pipelines ran concurrently and produced speech on '
          'separate destinations. No hardware audio was recorded or played.')
    record = {'mode': 'offline', 'sink': 'paced software' if args.paced_output else 'software',
              'semantic_alignment': 'not scored', 'routes': timings, 'completed_playbacks': playback_events}
    if args.trace:
        args.trace.write_text(json.dumps(record, indent=2), encoding='utf-8')
    print(json.dumps(record, ensure_ascii=False))


if __name__ == '__main__':
    main()
