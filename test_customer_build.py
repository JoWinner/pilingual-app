import json
import unittest
from email.message import Message
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from time import perf_counter
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from control_board import Conflict, CustomerBoard, CustomerStore, Handler, customer_settings, customer_report
from customer_service import AGREEMENT_VERSION, CustomerService, ServiceError


def blocked_audio_worker(events, *_):
    events.send(("preparing", {"message": "Opening Windows audio."}))
    Event().wait(5)


def wait_for(predicate, seconds):
    deadline = perf_counter() + seconds
    delay = Event()
    while perf_counter() < deadline:
        if predicate():
            return True
        delay.wait(0.025)
    return False


class CustomerBuildTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)

    def store(self):
        store = CustomerStore(self.path / "board.sqlite3")
        self.addCleanup(store.close)
        return store

    def test_customer_can_choose_a_voice_but_cannot_select_a_model(self):
        self.assertEqual(customer_settings({"customerVoice": "standard"})["customerVoice"], "standard")
        with self.assertRaises(ValueError):
            customer_settings({"model": "small"})

    def test_stop_releases_the_session_when_audio_is_blocked(self):
        board = CustomerBoard(self.store(), Mock())

        with patch("control_board.customer_audio_worker", blocked_audio_worker):
            session = board.start(customer_settings({}), "check")
            try:
                self.assertTrue(wait_for(lambda: (board.state(None)["active"] or {}).get("message"), 5))
                board.stop()
                self.assertTrue(wait_for(lambda: not board.busy(), 2),
                                "Stop left the session locked behind the audio call")
                self.assertEqual(board.store.report(session)["session"]["status"], "stopped")
            finally:
                self.release_board(board)

    def test_stalled_startup_fails_with_an_actionable_message(self):
        board = CustomerBoard(self.store(), Mock())
        with patch("control_board.customer_audio_worker", blocked_audio_worker), \
                patch("control_board.CALL_STARTUP_TIMEOUT", 0.35):
            session = board.start(customer_settings({}), "check")
            try:
                self.assertTrue(wait_for(lambda: not board.busy(), 3))
                report = board.state(session)["report"]
                self.assertEqual(report["session"]["status"], "failed")
                failure = next(event for event in report["events"] if event["kind"] == "error")
                self.assertIn("try again", failure["message"])
            finally:
                self.release_board(board)

    @staticmethod
    def release_board(board):
        if board.busy():
            try:
                board.stop()
            except Conflict:
                pass
            wait_for(lambda: not board.busy(), 6)

    def test_unsaved_transcript_is_live_only_and_saved_history_can_be_deleted(self):
        store = self.store()
        private = store.create(customer_settings({}))
        store.event(private, "phrase", spoken="Live only")
        self.assertEqual(store.report(private)["events"][0]["spoken"], "Live only")
        saved = store.create(customer_settings({"save_transcripts": True}))
        store.event(saved, "phrase", spoken="Saved locally")
        reopened = self.store()
        self.assertIsNone(reopened.report(private))
        self.assertEqual(reopened.report(saved)["events"][0]["spoken"], "Saved locally")
        reopened.clear_history()
        self.assertIsNone(reopened.report(saved))

    def test_diagnostics_omit_transcript_and_model(self):
        store = self.store()
        session = store.create(customer_settings({}))
        store.event(session, "phrase", spoken="Private", translation="Secret")
        store.event(session, "warning", message="provider detail")
        report = customer_report(store.report(session), diagnostics=True)
        self.assertNotIn("Private", str(report))
        self.assertNotIn("Secret", str(report))
        self.assertNotIn("model", str(report))
        self.assertNotIn("provider detail", str(report))

    def test_checkout_claim_credential_is_kept_out_of_frontend_response(self):
        vault = Mock()
        vault.load.return_value = {}
        service = CustomerService("https://example.convex.site", vault)
        service.request = Mock(side_effect=[{"url": "https://checkout.stripe.com/c/test", "checkoutId": "order"},
                                            {"token": "machine-secret", "account": {"companyName": "Acme"}}])
        self.assertEqual(service.checkout({"companyName": "Acme"}), {"url": "https://checkout.stripe.com/c/test"})
        self.assertTrue(vault.save.call_args.args[0]["checkout"]["claimSecret"])
        self.assertEqual(service.claim()["companyName"], "Acme")
        self.assertEqual(vault.save.call_args.args[0], {"token": "machine-secret"})

    def test_desktop_sign_in_keeps_claim_secret_out_of_ui_and_resumes_after_restart(self):
        vault = Mock()
        vault.load.return_value = {}
        service = CustomerService("https://example.convex.site", vault)
        url = "https://pilingual.jofolio.site/desktop/?request=order"
        service.request = Mock(return_value={"url": url, "requestId": "order"})
        self.assertEqual(service.start_sign_in({"agreementVersion": AGREEMENT_VERSION}), {"url": url})
        path, request = service.request.call_args.args
        self.assertEqual(path, "/v1/desktop/start")
        self.assertTrue(request["installationId"])
        self.assertTrue(request["claimSecret"])
        self.assertNotEqual(request["installationId"], request["claimSecret"])

        vault.load.return_value = vault.save.call_args.args[0]
        resumed = CustomerService("https://example.convex.site", vault)
        self.assertEqual(resumed.pending_sign_in(), {"url": url})
        resumed.request = Mock(side_effect=[None, {"token": "machine-secret", "account": {"companyName": "Acme"}}])
        self.assertIsNone(resumed.claim_sign_in())
        self.assertEqual(resumed.claim_sign_in(), {"companyName": "Acme"})
        resumed.request.assert_called_with("/v1/desktop/claim", {
            "requestId": "order", "claimSecret": request["claimSecret"],
        }, authenticated=False)
        self.assertEqual(vault.save.call_args.args[0], {"token": "machine-secret",
                                                        "installationId": request["installationId"]})

    def test_expired_desktop_request_clears_pending_but_reuses_installation(self):
        vault = Mock()
        vault.load.return_value = {"installationId": "stable-id", "desktopSignIn": {
            "requestId": "expired", "claimSecret": "old", "url": "https://example.com/desktop/",
        }}
        service = CustomerService("https://example.convex.site", vault)
        url = "https://example.com/desktop/?request=new"
        service.request = Mock(side_effect=[
            ServiceError("Expired", 410, "desktop_request_expired"), {"url": url, "requestId": "new"},
        ])
        with self.assertRaises(ServiceError):
            service.claim_sign_in()
        self.assertIsNone(service.pending_sign_in())
        self.assertEqual(service.start_sign_in({"agreementVersion": AGREEMENT_VERSION}), {"url": url})
        self.assertEqual(service.request.call_args.args[1]["installationId"], "stable-id")
        self.assertNotEqual(service.request.call_args.args[1]["claimSecret"], "old")

    def test_customer_server_serves_separate_ui_and_requires_agreement(self):
        service = Mock()
        service.account.return_value = {"companyName": "Acme"}
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        server.board = CustomerBoard(self.store(), service)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 1)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"

        with urlopen(base + "/", timeout=3) as response:
            html = response.read().decode("utf-8")
        self.assertIn("customer.js", html)
        self.assertNotIn("Whisper", html)
        with self.assertRaises(HTTPError) as blocked:
            urlopen(base + "/board.js", timeout=3)
        self.assertEqual(blocked.exception.code, 404)
        blocked.exception.close()
        with urlopen(base + "/api/account", timeout=3) as response:
            self.assertEqual(json.load(response), {"companyName": "Acme"})
        with patch("airpods_bench.refresh_audio_devices") as refresh, \
                patch("airpods_bench.find_endpoint", return_value=(1, {})):
            with urlopen(base + "/api/audio/setup", timeout=3) as response:
                self.assertTrue(json.load(response)["ready"])
            refresh.assert_called_once()
            refresh.reset_mock()
            server.board.current = {"id": 1, "status": "listening"}
            try:
                with urlopen(base + "/api/audio/setup", timeout=3) as response:
                    self.assertTrue(json.load(response)["ready"])
                refresh.assert_not_called()
            finally:
                server.board.current = None
        def missing_cable(direction, name):
            if name.startswith("Hi-Fi"):
                raise RuntimeError("missing")
            return 1, {}
        with patch("airpods_bench.refresh_audio_devices"), \
                patch("airpods_bench.find_endpoint", side_effect=missing_cable):
            with urlopen(base + "/api/audio/setup", timeout=3) as response:
                status = json.load(response)
            self.assertFalse(status["ready"])
            self.assertEqual([item["ready"] for item in status["devices"]], [True, True, False])
        with patch("control_board.webbrowser.open") as open_settings:
            request = Request(base + "/api/audio/settings", data=b"{}", headers={
                "Origin": base, "Content-Type": "application/json",
            })
            with urlopen(request, timeout=3) as response:
                self.assertEqual(response.status, 200)
            open_settings.assert_called_once_with("ms-settings:sound")

        request = Request(base + "/api/activate", data=b'{"code":"ABC"}', headers={
            "Origin": base, "Content-Type": "application/json",
        })
        with self.assertRaises(HTTPError) as agreement:
            urlopen(request, timeout=3)
        self.assertEqual(agreement.exception.code, 400)
        agreement.exception.close()
        service.activate.assert_not_called()
        for accepted in (False, True):
            service.start_sign_in.return_value = {"url": "https://pilingual.jofolio.site/desktop/"}
            data = {"agreementVersion": AGREEMENT_VERSION} if accepted else {}
            sign_in = Request(base + "/api/desktop/start", data=json.dumps(data).encode(), headers={
                "Origin": base, "Content-Type": "application/json",
            })
            if accepted:
                with urlopen(sign_in, timeout=3) as response:
                    self.assertEqual(json.load(response), service.start_sign_in.return_value)
                service.start_sign_in.assert_called_once_with(data)
            else:
                with self.assertRaises(HTTPError) as missing:
                    urlopen(sign_in, timeout=3)
                self.assertEqual(missing.exception.code, 400)
                missing.exception.close()
                service.start_sign_in.assert_not_called()

    def test_managed_stream_preserves_sample_boundaries_without_selecting_model(self):
        vault = Mock()
        vault.load.return_value = {"token": "test-token"}
        service = CustomerService("https://example.convex.site", vault)
        response = Mock()
        response.headers = Message()
        response.headers["Content-Type"] = "audio/pcm"
        response.read1.side_effect = [b"\x10", b"\x20\x30", b"\x40", b""]
        opened = Mock()
        opened.__enter__ = Mock(return_value=response)
        opened.__exit__ = Mock(return_value=False)
        service._open = Mock(return_value=opened)
        self.assertEqual(list(service.stream("Olá", "pt", "standard", "call", Event())),
                         [b"\x10\x20", b"\x30\x40"])
        path, request = service._open.call_args.args
        self.assertEqual(path, "/v1/speech")
        self.assertEqual(request["callId"], "call")
        self.assertNotIn("model", request)

    def test_cannot_replace_activation_during_call(self):
        board = CustomerBoard(self.store(), Mock())
        board.current = {"id": 1}
        operation = Mock()
        with self.assertRaises(Conflict):
            board.replace_activation(operation)
        operation.assert_not_called()
