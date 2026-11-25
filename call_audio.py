"""Persistent WASAPI endpoints and short, sample-clocked PCM buffers."""

from collections import deque
from contextlib import ExitStack
from dataclasses import dataclass
from threading import Lock
from time import perf_counter_ns

import numpy as np
import sounddevice as sd
import soxr
from pywebrtc_audio import AudioProcessor


DEVICE_RATE = 48_000
BLOCK_SAMPLES = DEVICE_RATE // 100
BLOCK_BYTES = BLOCK_SAMPLES * 2
SILENCE = bytes(BLOCK_BYTES)


@dataclass(frozen=True)
class AudioFrame:
    sample: int
    at_ns: int
    pcm: bytes


class CaptureBuffer:
    def __init__(self, capacity: int):
        self._frames = deque(maxlen=capacity)
        self._lock = Lock()
        self._next_sample = 0
        self.dropped = 0

    def push(self, pcm: bytes, samples: int, at_ns: int, *, discontinuity=False):
        with self._lock:
            if discontinuity or len(self._frames) == self._frames.maxlen:
                self.dropped += 1
            self._frames.append(AudioFrame(self._next_sample, at_ns, pcm))
            self._next_sample += samples

    def pop(self) -> AudioFrame | None:
        with self._lock:
            return self._frames.popleft() if self._frames else None

    def clear(self):
        with self._lock:
            self._frames.clear()


class RenderBuffer:
    def __init__(self, capacity: int, prebuffer: int):
        self._lock = Lock()
        self._pcm = bytearray()
        self._capacity = capacity
        self._prebuffer = prebuffer
        self._playing = False
        self._flushing = False
        self._first_queued_at = 0
        self.generation = 0
        self.overruns = 0
        self.underruns = 0

    def enqueue(self, generation: int, pcm: bytes) -> bool:
        if len(pcm) % 2:
            raise ValueError("Expected whole PCM16 samples.")
        with self._lock:
            if generation != self.generation:
                return False
            if len(self._pcm) + len(pcm) > self._capacity:
                self.overruns += 1
                return False
            if not self._pcm and pcm:
                self._first_queued_at = perf_counter_ns()
            self._pcm.extend(pcm)
            return True

    def flush(self, generation: int):
        with self._lock:
            if generation == self.generation:
                self._flushing = True

    def reset(self):
        with self._lock:
            self._pcm.clear()
            self.generation += 1
            self._playing = False
            self._flushing = False

    def render(self, size: int, *, gain: float = 1.0) -> bytes:
        with self._lock:
            if (not self._playing and not self._flushing and len(self._pcm) < self._prebuffer
                    and (not self._pcm or perf_counter_ns() - self._first_queued_at < 80_000_000)):
                return bytes(size)
            pcm = bytes(self._pcm[:size])
            del self._pcm[:size]
            if len(pcm) < size and not self._flushing:
                self.underruns += 1
            self._playing = len(pcm) == size
            if not self._pcm:
                self._flushing = False
        if gain != 1 and pcm:
            pcm = (np.frombuffer(pcm, dtype="<i2") * gain).astype("<i2").tobytes()
        return pcm.ljust(size, b"\0")


class Resampler:
    def __init__(self, input_rate: int, output_rate: int):
        self._stream = None if input_rate == output_rate else soxr.ResampleStream(
            input_rate, output_rate, 1, dtype="int16", quality="LQ")

    def convert(self, pcm: bytes, *, final: bool = False) -> bytes:
        if self._stream is None:
            return pcm
        samples = np.frombuffer(pcm, dtype="<i2")
        return self._stream.resample_chunk(samples, last=final).tobytes()


def endpoint_time_ns(clock, hardware_time: float) -> int:
    return perf_counter_ns() + round((hardware_time - clock.currentTime) * 1e9) if hardware_time > 0 else perf_counter_ns()


class CallAudio:
    def __init__(self, routes, *, prebuffer_ms: int = 60):
        self._routes = routes
        self._streams = ExitStack()
        self._opened = []
        self.microphone = CaptureBuffer(40)
        self.caller = CaptureBuffer(40)
        self.reference = CaptureBuffer(40)
        self.to_caller = RenderBuffer(prebuffer=prebuffer_ms * 96, capacity=750 * 96)
        self.headphones = RenderBuffer(prebuffer=prebuffer_ms * 96, capacity=750 * 96)
        self.headphone_gain = 1.0

    @property
    def active(self) -> bool:
        return all(stream.active for stream in self._opened)

    def __enter__(self):
        try:
            self._open(sd.RawOutputStream, self._routes.headphones,
                       self._render_handler(self.headphones, self.reference))
            self._open(sd.RawOutputStream, self._routes.to_caller, self._render_handler(self.to_caller))
            self._open(sd.RawInputStream, self._routes.microphone, self._capture_handler(self.microphone))
            self._open(sd.RawInputStream, self._routes.from_caller, self._capture_handler(self.caller))
        except BaseException:
            self._streams.close()
            raise
        return self

    def __exit__(self, *_):
        self.to_caller.reset()
        self.headphones.reset()
        self._streams.close()
        self._opened.clear()

    def _open(self, factory, device, callback):
        stream = self._streams.enter_context(factory(
            device=device, samplerate=DEVICE_RATE, blocksize=BLOCK_SAMPLES,
            channels=1, dtype="int16", latency="low", callback=callback,
            extra_settings=sd.WasapiSettings(auto_convert=True)))
        self._opened.append(stream)

    @staticmethod
    def _capture_handler(buffer):
        def capture(indata, frames, clock, status):
            buffer.push(bytes(indata), frames, endpoint_time_ns(clock, clock.inputBufferAdcTime),
                        discontinuity=bool(status.input_overflow))
        return capture

    def _render_handler(self, buffer, reference=None):
        def render(outdata, frames, clock, status):
            if status.output_underflow:
                buffer.underruns += 1
            pcm = buffer.render(frames * 2, gain=self.headphone_gain if reference is not None else 1)
            outdata[:] = pcm
            if reference is not None:
                reference.push(pcm, frames, endpoint_time_ns(clock, clock.outputBufferDacTime))
        return render


class EchoCancellation:
    """Use emitted headset samples as the AEC render reference."""

    def __init__(self, reference: CaptureBuffer):
        self._reference = reference
        self._next = None
        self._processor = AudioProcessor(
            sample_rate=DEVICE_RATE, noise_suppression=True, echo_cancellation=True)
        self._duck_until = 0

    def process(self, capture: AudioFrame) -> tuple[bytes, float]:
        played = None
        if self._next is None:
            self._next = self._reference.pop()
        while self._next is not None and self._next.at_ns <= capture.at_ns + 2_000_000:
            played = self._next
            self._next = self._reference.pop()
        if played is not None and capture.at_ns - played.at_ns <= 35_000_000:
            far = played.pcm
            self._processor.stream_delay_ms = max(0, round((capture.at_ns - played.at_ns) / 1e6))
        else:
            far = SILENCE
        if len(capture.pcm) != BLOCK_BYTES or len(far) != BLOCK_BYTES:
            raise RuntimeError("Windows did not deliver a ten-millisecond echo cancellation block.")
        clean = self._processor.process(np.frombuffer(capture.pcm, dtype="<i2"),
                                        np.frombuffer(far, dtype="<i2"))
        if self._processor.speech_probability >= .65 and np.mean(np.abs(clean.astype(np.int32))) > 110:
            self._duck_until = capture.at_ns + 150_000_000
        return clean.tobytes(), .32 if capture.at_ns < self._duck_until else 1.0
