from contextlib import contextmanager
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

from call_audio import BLOCK_BYTES, BLOCK_SAMPLES, CallAudio, CaptureBuffer, RenderBuffer


class CallAudioTest(TestCase):
    def test_input_overload_discards_old_audio_and_keeps_sample_clock(self):
        source = CaptureBuffer(2)
        for count in range(3):
            source.push(bytes([count]) * 4, 2, 10_000 + count)
        first = source.pop()
        self.assertEqual((first.sample, first.at_ns, first.pcm), (2, 10_001, b"\x01" * 4))
        self.assertEqual(source.pop().sample, 4)
        self.assertEqual(source.dropped, 1)

    def test_reset_rejects_previous_generation_even_after_queue_drains(self):
        output = RenderBuffer(capacity=16, prebuffer=4)
        old = output.generation
        self.assertTrue(output.enqueue(old, b"\x01\x00" * 4))
        output.reset()
        self.assertFalse(output.enqueue(old, b"\x02\x00" * 4))
        self.assertEqual(output.render(8), bytes(8))
        self.assertTrue(output.enqueue(output.generation, b"\x03\x00" * 4))
        self.assertEqual(output.render(8), b"\x03\x00" * 4)

    def test_backlog_rejects_overflow_without_overwriting_queue(self):
        output = RenderBuffer(capacity=8, prebuffer=2)
        turn = output.generation
        self.assertTrue(output.enqueue(turn, b"\x01\x00" * 4))
        self.assertFalse(output.enqueue(turn, b"\x02\x00"))
        self.assertEqual(output.overruns, 1)
        self.assertEqual(output.render(8), b"\x01\x00" * 4)

    def test_short_end_of_stream_bypasses_prebuffer_and_preserves_order(self):
        output = RenderBuffer(capacity=16, prebuffer=8)
        generation = output.generation
        self.assertTrue(output.enqueue(generation, b"\x04\x00" * 2))
        self.assertEqual(output.render(8), bytes(8))
        output.flush(generation)
        self.assertEqual(output.render(8), b"\x04\x00" * 2 + bytes(4))

    def test_render_reference_uses_actual_ducked_audio(self):
        source = b"\xE8\x03" * 4
        output = RenderBuffer(capacity=16, prebuffer=4)
        self.assertTrue(output.enqueue(output.generation, source))
        self.assertEqual(output.render(8, gain=.25), b"\xFA\x00" * 4)

    def test_persistent_callbacks_keep_cables_separate_and_feed_headphone_reference(self):
        opened = {}
        closed = []

        @contextmanager
        def stream(**options):
            device = options["device"]
            opened[device] = options["callback"]
            yield SimpleNamespace(active=True)
            closed.append(device)

        routes = SimpleNamespace(headphones=10, to_caller=11, microphone=12, from_caller=13)
        clock = SimpleNamespace(currentTime=1, inputBufferAdcTime=1, outputBufferDacTime=1)
        flags = SimpleNamespace(input_overflow=False, output_underflow=False)
        with patch("call_audio.sd.RawInputStream", stream), patch("call_audio.sd.RawOutputStream", stream):
            with CallAudio(routes, prebuffer_ms=10) as engine:
                opened[12](b"\x03\x00" * BLOCK_SAMPLES, BLOCK_SAMPLES, clock, flags)
                opened[13](b"\x04\x00" * BLOCK_SAMPLES, BLOCK_SAMPLES, clock, flags)
                self.assertEqual(engine.microphone.pop().pcm, b"\x03\x00" * BLOCK_SAMPLES)
                self.assertEqual(engine.caller.pop().pcm, b"\x04\x00" * BLOCK_SAMPLES)
                engine.headphone_gain = .5
                engine.headphones.enqueue(engine.headphones.generation, b"\x08\x00" * BLOCK_SAMPLES)
                engine.to_caller.enqueue(engine.to_caller.generation, b"\x0A\x00" * BLOCK_SAMPLES)
                headphone, cable = bytearray(BLOCK_BYTES), bytearray(BLOCK_BYTES)
                opened[10](headphone, BLOCK_SAMPLES, clock, flags)
                opened[11](cable, BLOCK_SAMPLES, clock, flags)
                self.assertEqual(headphone, b"\x04\x00" * BLOCK_SAMPLES)
                self.assertEqual(cable, b"\x0A\x00" * BLOCK_SAMPLES)
                self.assertEqual(engine.reference.pop().pcm, headphone)
                self.assertIsNone(engine.reference.pop())
        self.assertEqual(closed, [13, 12, 11, 10])
