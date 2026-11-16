"""Regression coverage for control-board settings and persistent activity."""
import tempfile
import unittest
from pathlib import Path
from queue import Queue
from threading import Event
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import patch

from control_board import Board, Conflict, Store, validate_settings


class SettingsTests(unittest.TestCase):
    def test_reverse_pair_and_alternate_model(self):
        settings = validate_settings({"mode": "dub", "language": "zh", "model": "small"})
        self.assertEqual((settings["language"], settings["model"]), ("zh", "small"))

    def test_unsupported_settings_are_rejected(self):
        for field, value in [("model", "../other"), ("language", "es"), ("pause", float("nan")),
                             ("seconds", True), ("denoise", "false")]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                validate_settings({field: value})


class StoreTests(unittest.TestCase):
    def test_reopened_session_report_links_activity_to_saved_transcript(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "board.sqlite3"
            store = Store(path)
            session = store.create(validate_settings({}))
            store.event(session, "phrase", phrase="a", spoken="Hello.", translation="你好。")
            store.event(session, "playback", phrase="a", delay=2.0)
            store.event(session, "playback", phrase="b", delay=3.0)
            store.finish(session, "stopped")
            report = Store(path).report(session)
            self.assertEqual(report["session"]["status"], "stopped")
            self.assertEqual(report["events"][0]["translation"], "你好。")
            self.assertEqual(report["events"][1]["phrase"], report["events"][0]["phrase"])
            self.assertEqual(report["metrics"]["phrases"], 1)
            self.assertEqual(report["metrics"]["median_delay"], 2.5)


class ComposerTests(unittest.TestCase):
    def test_live_typed_reply_is_dubbed_and_linked_to_saved_entry(self):
        import airpods_call as call

        with tempfile.TemporaryDirectory() as directory:
            board = Board(Store(Path(directory) / "board.sqlite3"))
            session = board.store.create(validate_settings({}))
            stopped = Event()
            pending = Queue(maxsize=3)
            board.current = {"id": session, "status": "listening", "stop": stopped,
                             "input": (False, 0), "language": "en", "typed_pending": pending}
            board.add_text(" Hello ", "en", session=session)
            original = board.store.report(session)["events"][0]
            self.assertEqual(pending.qsize(), 1)

            def emit(kind, **detail):
                board.store.event(session, kind, **detail)
                if kind == "playback":
                    stopped.set()

            capture = SimpleNamespace(pending=Queue(), label="To caller", allowed=lambda _: False)
            with patch.object(call, "recognize") as recognize, \
                    patch.object(call, "synthesize", return_value=(b"\x01\x02", 16000)), \
                    patch.object(call, "play", return_value=perf_counter()) as play:
                call.dub(capture, None, lambda text: "你好", None, "en", "zh", 102, stopped,
                         emit=emit, typed_pending=pending)
            recognize.assert_not_called()
            self.assertEqual(play.call_args.args[2], 102)
            report = board.store.report(session)
            self.assertEqual([item["kind"] for item in report["events"]],
                             ["typed", "typed_translation", "playback"])
            self.assertTrue(all(item["phrase"] == original["phrase"] for item in report["events"]))
            self.assertEqual(report["metrics"]["typed"], 1)
            self.assertEqual(report["metrics"]["phrases"], 0)
            self.assertEqual(report["metrics"]["dubbed"], 1)

    def test_idle_typing_groups_entries_and_exports_text(self):
        with tempfile.TemporaryDirectory() as directory:
            board = Board(Store(Path(directory) / "board.sqlite3"))
            session = board.add_text("  First line.  ", "en")
            self.assertEqual(board.add_text("下一句。", "zh"), session)
            report = board.store.report(session)
            self.assertEqual(report["session"]["task"], "text")
            self.assertEqual([item["spoken"] for item in report["events"]],
                             ["First line.", "下一句。"])
            self.assertEqual(report["metrics"]["typed"], 2)
            self.assertEqual(report["metrics"]["phrases"], 0)
            with self.assertRaises(ValueError):
                board.add_text(" ", "en")

    def test_keyboard_switch_invalidates_pre_pause_audio_and_saves_into_active_session(self):
        with tempfile.TemporaryDirectory() as directory:
            board = Board(Store(Path(directory) / "board.sqlite3"))
            session = board.store.create(validate_settings({"language": "zh"}))
            board.current = {"id": session, "status": "listening", "stop": Event(),
                             "input": (True, 0), "language": "zh"}
            captured_at = perf_counter()
            with self.assertRaises(Conflict):
                board.add_text("Only in keyboard mode.", "en")
            board.set_input(session, "keyboard")
            self.assertFalse(board.mic_allowed(board.current, captured_at))
            self.assertEqual(board.add_text("你好", "en", session=session), session)
            board.set_input(session, "mic")
            self.assertFalse(board.mic_allowed(board.current, captured_at))
            self.assertTrue(board.mic_allowed(board.current, perf_counter()))
            report = board.store.report(session)
            self.assertEqual(report["events"][-2]["source"], "zh")
            self.assertEqual(report["metrics"]["typed"], 1)
