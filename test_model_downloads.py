"""Customer model inventory and download lifecycle regressions."""

import tempfile
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from multiprocessing import Pipe
from pathlib import Path
from threading import Event, Lock, Thread
from time import perf_counter
from unittest.mock import patch

import airpods_translate as speech
from model_downloads import ModelDownloads, download_model, model_catalog


def stalled_download(sender, model_id):
    with sender:
        sender.send({"status": "downloading", "received": 10, "total": 100})
        Event().wait(30)


def completed_download(sender, model_id):
    with sender:
        sender.send({"status": "complete"})


class ModelDownloadTests(unittest.TestCase):
    def test_customer_voice_inventory_and_settings_action_use_windows(self):
        downloads = ModelDownloads(Lock())
        with patch.object(speech, "uses_windows_voices", return_value=True), \
                patch("windows_voice.installed_languages", return_value={"en", "pt"}), \
                patch("windows_voice.open_voice_settings") as open_settings:
            snapshot = downloads.snapshot()
            voices = {item["id"]: item for item in snapshot["models"] if item["group"] == "Offline voices"}
            self.assertEqual(voices["voice:en"]["status"], "downloaded")
            self.assertEqual(voices["voice:pt"]["managedBy"], "windows")
            self.assertEqual(voices["voice:ja"]["status"], "missing")
            with downloads.lock:
                downloads.start("voice:ja")
            open_settings.assert_called_once_with()
            self.assertFalse(downloads.snapshot()["busy"])

    def test_successful_worker_keeps_complete_status_when_pipe_closes(self):
        downloads = ModelDownloads(Lock())
        with patch("model_downloads.download_model", completed_download):
            with downloads.lock:
                downloads.start("recognition")
            deadline = perf_counter() + 5
            while perf_counter() < deadline and downloads.snapshot()["busy"]:
                Event().wait(0.02)
            self.assertFalse(downloads.snapshot()["busy"])
            self.assertEqual(downloads.snapshot()["download"]["status"], "complete")

    def test_download_worker_stores_assets_that_inventory_recognizes(self):
        from urllib.request import urlopen

        class ModelServer(BaseHTTPRequestHandler):
            def do_GET(self):
                data = b"download fixture"
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *_):
                pass

        with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(("127.0.0.1", 0), ModelServer) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            receiver, sender = Pipe(duplex=False)
            root = Path(folder)
            try:
                with patch.object(speech, "MODELS", root), patch.object(speech, "BUNDLED_MODELS", root / "bundled"), \
                        patch.object(speech, "urlopen", side_effect=lambda *args, **kwargs: urlopen(
                            f"http://127.0.0.1:{server.server_port}/model", timeout=2)):
                    self.assertEqual(model_catalog()[0]["status"], "missing")
                    download_model(sender, "recognition")
                    updates = []
                    while not updates or updates[-1]["status"] != "complete":
                        updates.append(receiver.recv())
                    self.assertEqual(updates[-1]["status"], "complete")
                    self.assertEqual(model_catalog()[0]["status"], "downloaded")
                    self.assertEqual((root / "whisper-base/model.bin").read_bytes(), b"download fixture")
            finally:
                sender.close()
                receiver.close()
                server.shutdown()
                thread.join(2)

    def test_catalog_counts_complete_bundled_and_downloaded_assets(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            bundled = root / "bundled"
            cache = root / "cache"
            for name in speech.WHISPER_FILES:
                file = bundled / "whisper-base" / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b"model")
            for name in ("de_DE-thorsten-low.onnx", "de_DE-thorsten-low.onnx.json"):
                file = cache / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(b"voice")
            with patch.object(speech, "MODELS", cache), patch.object(speech, "BUNDLED_MODELS", bundled):
                models = {item["id"]: item for item in model_catalog()}
                self.assertTrue(models["recognition"]["included"])
                self.assertEqual(models["recognition"]["status"], "downloaded")
                self.assertEqual(models["voice:de"]["status"], "downloaded")
                self.assertFalse(models["voice:de"]["included"])
                self.assertEqual(models["translation:en:de"]["status"], "missing")
                (cache / "de_DE-thorsten-low.onnx.json").write_bytes(b"")
                models = {item["id"]: item for item in model_catalog()}
                self.assertEqual(models["voice:de"]["status"], "missing")

    def test_download_can_be_cancelled_while_network_is_blocked(self):
        from control_board import Conflict
        downloads = ModelDownloads(Lock())
        with patch("model_downloads.download_model", stalled_download):
            with downloads.lock:
                downloads.start("voice:de")
                with self.assertRaises(Conflict):
                    downloads.start("voice:en")
            try:
                deadline = perf_counter() + 5
                while perf_counter() < deadline and downloads.snapshot()["download"].get("received") != 10:
                    Event().wait(0.02)
                self.assertEqual(downloads.snapshot()["download"]["received"], 10)
                with downloads.lock:
                    downloads.cancel()
                deadline = perf_counter() + 2
                while perf_counter() < deadline and downloads.snapshot()["busy"]:
                    Event().wait(0.02)
                self.assertFalse(downloads.snapshot()["busy"])
                self.assertEqual(downloads.snapshot()["download"]["status"], "cancelled")
            finally:
                with downloads.lock:
                    downloads.cancel()

    def test_invalid_model_id_is_rejected(self):
        downloads = ModelDownloads(Lock())
        with self.assertRaises(ValueError):
            downloads.start("../../private-file")
        self.assertFalse(downloads.snapshot()["busy"])


if __name__ == "__main__":
    unittest.main()
