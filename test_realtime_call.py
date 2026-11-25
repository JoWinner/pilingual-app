import asyncio
from unittest import IsolatedAsyncioTestCase, TestCase

import numpy as np

from call_audio import BLOCK_SAMPLES, BLOCK_BYTES, CaptureBuffer, RenderBuffer
from realtime_call import PcmPacer, TranslatedClauses, interpret, synthesize_captions
from realtime_translation import FRAME_BYTES, TranslationEvent


class ClauseTest(TestCase):
    def test_carries_fragmented_words_and_preserves_decimal_and_chinese_punctuation(self):
        clauses = TranslatedClauses()
        self.assertEqual(clauses.append("Pague 1."), [])
        self.assertEqual(clauses.append("50 hoje. Pró"), ["Pague 1.50 hoje."])
        self.assertEqual(clauses.append("ximo。"), ["Próximo。"])

    def test_commits_clear_long_clauses_while_holding_the_following_fragment(self):
        clauses = TranslatedClauses()
        self.assertEqual(clauses.append("O preço da passagem é 1,"), [])
        self.assertEqual(clauses.append("50 euro ao todo, mas ain"), ["O preço da passagem é 1,50 euro ao todo,"])
        self.assertEqual(clauses.append("da não paguei."), ["mas ainda não paguei."])


class RealtimeCallTest(IsolatedAsyncioTestCase):
    async def test_unpunctuated_short_reply_reaches_voice_without_closing_translation(self):
        inbox = asyncio.Queue()
        said = asyncio.Future()

        class Voice:
            async def say(self, text):
                said.set_result(text)

        worker = asyncio.create_task(synthesize_captions(Voice(), inbox))
        try:
            await inbox.put("Sim")
            self.assertEqual(await asyncio.wait_for(said, 1.2), "Sim")
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

    async def test_pcm_pacer_keeps_a_large_fish_burst_in_order(self):
        played = []
        source = b"\x00\x10" * 24_000
        loop = asyncio.get_running_loop()
        started = loop.time()

        async def render(pcm):
            played.append((loop.time() - started, pcm))

        await PcmPacer(24_000).write(source, render)
        self.assertEqual(b"".join(pcm for _, pcm in played), source)
        self.assertLess(played[0][0], .1)
        self.assertGreater(played[-1][0], .65)

    async def test_revoices_only_selected_route_and_sends_both_audio_tracks(self):
        frames_by_route = {"direct": [], "clone": []}
        heard = []

        class Translator:
            def __init__(self, route):
                self.route = route
                self.input_seen = asyncio.Event()

            async def send(self, block):
                frames_by_route[self.route].append(block)
                self.input_seen.set()

            async def events(self):
                await self.input_seen.wait()
                yield TranslationEvent("audio", b"\x00\x04" * 4800)
                yield TranslationEvent("translation", "Olá!")
                await asyncio.Future()

        class Voice:
            def __init__(self):
                self.text = asyncio.Event()

            async def say(self, text):
                heard.append(text)
                self.text.set()

            async def audio(self):
                await self.text.wait()
                yield b"\x00\x18" * 4800
                await asyncio.Future()

        direct, clone = CaptureBuffer(40), CaptureBuffer(40)
        for _ in range(24):
            direct.push(bytes(BLOCK_BYTES), BLOCK_SAMPLES, 0)
            clone.push(b"\x00\x10" * BLOCK_SAMPLES, BLOCK_SAMPLES, 0)
        direct_output = RenderBuffer(50_000, BLOCK_BYTES)
        clone_output = RenderBuffer(50_000, BLOCK_BYTES)

        async def run():
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(interpret(direct, direct_output, Translator("direct")))
                tasks.create_task(interpret(clone, clone_output, Translator("clone"), voice=Voice()))

        task = asyncio.create_task(run())
        try:
            async with asyncio.timeout(2):
                while not heard or not frames_by_route["direct"]:
                    await asyncio.sleep(.005)
                await asyncio.sleep(.025)
            self.assertEqual(len(frames_by_route["direct"][0]), FRAME_BYTES)
            quiet = np.frombuffer(frames_by_route["direct"][0], dtype="<i2")
            speech = np.frombuffer(frames_by_route["clone"][0], dtype="<i2")
            self.assertLessEqual(np.max(np.abs(quiet)), 2)
            self.assertGreater(np.mean(speech), 3000)
            self.assertEqual(heard, ["Olá!"])
            direct_samples = np.frombuffer(direct_output.render(960), dtype="<i2")
            clone_samples = np.frombuffer(clone_output.render(960), dtype="<i2")
            self.assertAlmostEqual(np.mean(direct_samples), 1024, delta=160)
            self.assertAlmostEqual(np.mean(clone_samples), 6144, delta=500)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

        self.assertEqual(direct_output.render(BLOCK_BYTES), bytes(BLOCK_BYTES))
        self.assertEqual(clone_output.render(BLOCK_BYTES), bytes(BLOCK_BYTES))
