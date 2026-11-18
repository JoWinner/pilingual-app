
"""Run the local πlingual control board and persist session events."""
import argparse
import ctypes
import io
import json
import os
import sqlite3
import sys
import webbrowser
import wave
from contextlib import closing, contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Queue
from statistics import median
from threading import Event, Lock, RLock, Thread
from time import perf_counter, time
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen
from uuid import uuid4

from customer_service import (
    AGREEMENT_VERSION, CustomerService, ManagedCallVoice, ManagedVoiceError, ServiceError, WindowsVault,
)
from languages import LANGUAGES, default_caller
from voice_providers import (
    CLONE_FORMATS, MAX_CLONE_BYTES, PCM_RATE, PROVIDERS, VoiceConfigError, VoiceError,
    clone_status, create_clone, load_cloud_voice, valid_clone_id,
)

UI = Path(__file__).resolve().with_name("board")
DATA = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Pi-lingual"
DEFAULTS = {"mode": "dub", "language": "en", "caller_language": "zh", "model": "base", "seconds": 20,
            "pause": 0.9, "denoise": False, "voice_provider": "local", "voice_clone": ""}
INSTANCE = {"app": "pilingual-control-board", "version": 1}
CUSTOMER_SETTINGS = {"mode", "language", "caller_language", "customerVoice", "save_transcripts"}
PRIVATE_SESSION_START = 2**52
PREVIEW_LINES = {
    "en": "Hello, how can I help you today?", "zh": "您好，今天有什么可以帮您？",
    "ar": "مرحبًا، كيف يمكنني مساعدتك اليوم؟", "de": "Guten Tag, wie kann ich Ihnen helfen?",
    "ja": "こんにちは。どのようなご用件でしょうか？", "pt": "Olá, como posso ajudar você hoje?",
    "ru": "Здравствуйте, чем я могу вам помочь?",
}
CLONE_STATUS_MESSAGES = {
    "processing": "This clone is still processing. Refresh voices and try again.",
    "verification": "Verify this clone in ElevenLabs, then refresh voices.",
    "failed": "The provider could not create this clone. Try a new recording.",
    "unavailable": "This clone is unavailable with the current provider account.",
}


def settings_with_defaults(values):
    settings = DEFAULTS | values
    if "caller_language" not in values:
        settings["caller_language"] = default_caller(settings["language"])
    return settings


def validate_settings(values):
    if not isinstance(values, dict) or values.keys() - DEFAULTS.keys():
        raise ValueError("Unknown session settings.")
    settings = settings_with_defaults(values)
    for field, choices in [("mode", ("dub", "transcribe")), ("language", tuple(LANGUAGES)),
                           ("caller_language", tuple(LANGUAGES)),
                           ("model", ("base", "small")), ("voice_provider", ("local", *PROVIDERS))]:
        if settings[field] not in choices:
            raise ValueError(f"Unsupported {field}.")
    if settings["mode"] == "dub" and settings["language"] == settings["caller_language"]:
        raise ValueError("Choose different languages for you and the caller.")
    seconds, pause = settings["seconds"], settings["pause"]
    if type(seconds) is not int or not 2 <= seconds <= 25:
        raise ValueError("Phrase limit must be an integer from 2 to 25 seconds.")
    if type(pause) not in (float, int) or not 0.3 <= pause <= 3:
        raise ValueError("Pause must be between 0.3 and 3 seconds.")
    if type(settings["denoise"]) is not bool:
        raise ValueError("Noise cleanup must be on or off.")
    clone = settings["voice_clone"]
    if clone != "" and (not valid_clone_id(clone) or settings["mode"] != "dub"
                        or settings["voice_provider"] == "local"):
        raise ValueError("Choose a valid clone for a cloud dubbing voice.")
    return settings


def customer_settings(values):
    if not isinstance(values, dict) or values.keys() - CUSTOMER_SETTINGS:
        raise ValueError("Check your call settings and try again.")
    voice = values.get("customerVoice", "standard")
    save = values.get("save_transcripts", False)
    if not isinstance(voice, str) or not valid_clone_id(voice) or type(save) is not bool:
        raise ValueError("Choose a voice and try again.")
    settings = validate_settings({key: value for key, value in values.items()
                                  if key in ("mode", "language", "caller_language")})
    return settings | {"customerVoice": voice, "save_transcripts": save}


class Store:
    def __init__(self, path, *, id_floor=0):
        self.path = path
        self.id_floor = id_floor
        self.memory = None
        self.lock = RLock()
        if path is None:
            self.memory = sqlite3.connect(":memory:", check_same_thread=False)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS sessions (
                    id INTEGER PRIMARY KEY, started REAL NOT NULL, ended REAL,
                    task TEXT NOT NULL, status TEXT NOT NULL, settings TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY, session INTEGER NOT NULL REFERENCES sessions(id),
                    at REAL NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS session_events ON events (session, id);
                CREATE TABLE IF NOT EXISTS voice_clones (
                    provider TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
                    PRIMARY KEY (provider, id)
                );
            """)

    @contextmanager
    def connect(self):
        if self.memory is not None:
            with self.lock, self.memory as db:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA foreign_keys = ON")
                yield db
            return
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            yield db

    def save_clone(self, clone):
        with self.connect() as db:
            db.execute("""
                INSERT INTO voice_clones (provider, id, name, status) VALUES (:provider, :id, :name, :status)
                ON CONFLICT (provider, id) DO UPDATE SET name = excluded.name, status = excluded.status
            """, clone)

    def clones(self):
        with self.connect() as db:
            return [dict(row) for row in db.execute("SELECT * FROM voice_clones ORDER BY name COLLATE NOCASE, id")]

    def clone(self, provider, voice_id):
        with self.connect() as db:
            row = db.execute("SELECT * FROM voice_clones WHERE provider = ? AND id = ?",
                             (provider, voice_id)).fetchone()
            if row is None:
                raise ValueError("This voice clone is not saved for the selected provider.")
            return dict(row)

    def set_clone_status(self, provider, voice_id, status):
        with self.connect() as db:
            db.execute("UPDATE voice_clones SET status = ? WHERE provider = ? AND id = ?",
                       (status, provider, voice_id))

    def create(self, settings, task="session"):
        with self.connect() as db:
            return db.execute(
                """INSERT INTO sessions (id, started, task, status, settings)
                   SELECT MAX(COALESCE(MAX(id), 0), ?) + 1, ?, ?, ?, ? FROM sessions""",
                (self.id_floor, time(), task, "in progress", json.dumps(settings)),
            ).lastrowid

    def clear_history(self):
        with self.connect() as db:
            db.execute("PRAGMA secure_delete = ON")
            db.execute("DELETE FROM events")
            db.execute("DELETE FROM sessions")

    def close(self):
        if self.memory is not None:
            with self.lock:
                self.memory.close()

    def finish(self, session, status):
        with self.connect() as db:
            db.execute("UPDATE sessions SET status = ?, ended = ? WHERE id = ?",
                       (status, time(), session))

    def event(self, session, kind, **detail):
        with self.connect() as db:
            self.insert_event(db, session, kind, detail)

    @staticmethod
    def insert_event(db, session, kind, detail):
        db.execute("INSERT INTO events (session, at, kind, detail) VALUES (?, ?, ?, ?)",
                   (session, time(), kind, json.dumps(detail, ensure_ascii=False)))

    def add_text(self, session, text, language, *, phrase=None):
        with self.connect() as db:
            if session is None:
                latest = db.execute("SELECT id, task FROM sessions ORDER BY id DESC LIMIT 1").fetchone()
                if latest and latest["task"] == "text":
                    session = latest["id"]
                else:
                    settings = settings_with_defaults({"language": language})
                    session = db.execute("""
                        INSERT INTO sessions (id, started, task, status, settings)
                        SELECT MAX(COALESCE(MAX(id), 0), ?) + 1, ?, 'text', 'saved', ? FROM sessions
                    """, (self.id_floor, time(), json.dumps(settings))).lastrowid
                db.execute("UPDATE sessions SET ended = ? WHERE id = ?", (time(), session))
            self.insert_event(db, session, "typed", {
                "phrase": phrase or uuid4().hex, "spoken": text, "source": language, "route": "Keyboard",
            })
        return session

    @staticmethod
    def session(row):
        return dict(row) | {"settings": settings_with_defaults(json.loads(row["settings"]))}

    def recent(self):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM sessions ORDER BY id DESC LIMIT 50").fetchall()
        return [self.session(row) for row in rows]

    def report(self, session, *, recent_only=False):
        with self.connect() as db:
            record = db.execute("SELECT * FROM sessions WHERE id = ?", (session,)).fetchone()
            if record is None:
                return None
            if recent_only:
                rows = db.execute("""
                    SELECT * FROM events WHERE session = ? ORDER BY id DESC LIMIT 121
                """, (session,)).fetchall()
                truncated = len(rows) > 120
                rows = rows[:120]
                rows.reverse()
            else:
                truncated = False
                rows = db.execute("""
                    SELECT * FROM events WHERE session = ? ORDER BY id
                """, (session,)).fetchall()
            delays = [row[0] for row in db.execute("""
                SELECT json_extract(detail, '$.delay') FROM events
                WHERE session = ? AND kind = 'playback'
            """, (session,))]
            counts = dict(db.execute("""
                SELECT kind, count(*) FROM events
                WHERE session = ? AND kind IN ('phrase', 'typed') GROUP BY kind
            """, (session,)))
            opened = db.execute("""
                SELECT 1 FROM events WHERE session = ? AND kind IN ('ready', 'check') LIMIT 1
            """, (session,)).fetchone() is not None
        return {
            "session": self.session(record),
            "truncated": truncated,
            "opened": opened,
            "metrics": {"phrases": counts.get("phrase", 0), "typed": counts.get("typed", 0),
                        "dubbed": len(delays),
                        "median_delay": median(delays) if delays else None},
            "events": [json.loads(row["detail"]) | {"kind": row["kind"], "at": row["at"],
                       "id": row["id"]} for row in rows],
        }


class Conflict(ValueError):
    pass


class Board:
    def __init__(self, store):
        self.store = store
        self.lock = Lock()
        self.current = None
        self.closing = False

    def refresh_clone(self, provider, voice_id):
        clone = self.store.clone(provider, voice_id)
        status = clone_status(provider, voice_id, was_unverified=clone["status"] == "verification")
        self.store.set_clone_status(provider, voice_id, status)
        return clone | {"status": status}

    def call_voices(self, settings):
        provider = settings["voice_provider"]
        source, target = settings["language"], settings["caller_language"]
        voice_id = settings.get("voice_clone")
        if not voice_id:
            cloud = load_cloud_voice(provider, languages=(source, target))
            return cloud, cloud
        try:
            clone = self.refresh_clone(provider, voice_id)
        except ValueError as error:
            raise VoiceConfigError(str(error)) from None
        if clone["status"] != "ready":
            raise VoiceConfigError(CLONE_STATUS_MESSAGES[clone["status"]])
        return (load_cloud_voice(provider, languages=(target,), voice_id=voice_id),
                load_cloud_voice(provider, languages=(source,), allow_missing=True))

    def voice_options(self, settings):
        if settings["voice_provider"] == "local":
            return {}
        outgoing, incoming = self.call_voices(settings)
        return {"outgoing_cloud": outgoing, "incoming_cloud": incoming}

    def error_message(self, error):
        return str(error) or type(error).__name__

    def start(self, settings, task):
        with self.lock:
            if self.closing:
                raise Conflict("The board is closing.")
            if self.current is not None:
                raise Conflict("A session or audio check is already running.")
            session = self.store.create(settings, task)
            self.current = {"id": session, "stop": Event(), "level": 0, "muted": False,
                            "input": (True, 0), "language": settings["language"],
                            "status": "checking" if task == "check" else "starting"}
            if task == "session" and settings["mode"] == "dub":
                self.current["typed_pending"] = Queue(maxsize=3)
            Thread(target=self.run, args=(session, settings, task, self.current["stop"]),
                   daemon=True).start()
            return session

    def stop(self):
        with self.lock:
            if self.current is None:
                raise Conflict("There is no running session.")
            self.current["status"] = "stopping"
            self.current["stop"].set()

    @staticmethod
    def mic_allowed(active, captured_at):
        enabled, since = active["input"]
        return enabled and captured_at >= since

    def set_input(self, session, mode):
        if type(session) is not int or mode not in ("mic", "keyboard"):
            raise ValueError("Invalid transcript input mode.")
        with self.lock:
            active = self.current
            if active is None or active["id"] != session or active["status"] != "listening":
                raise Conflict("The live session changed. Try again when it is listening.")
            enabled = mode == "mic"
            if enabled != active["input"][0]:
                self.store.event(session, "input", message=(
                    "Local microphone resumed." if enabled else "Local microphone paused for typing."
                ))
                active["input"] = (enabled, perf_counter())
                active["level"] = 0
                active["muted"] = False

    def add_text(self, text, language, *, session=None):
        if not isinstance(text, str) or not 0 < len(text.strip()) <= 1200:
            raise ValueError("Enter between 1 and 1,200 characters.")
        if language not in tuple(LANGUAGES) or (session is not None and type(session) is not int):
            raise ValueError("Invalid transcript settings.")
        with self.lock:
            if self.closing:
                raise Conflict("The board is closing.")
            active = self.current
            if active is not None:
                if active["id"] != session or active["status"] != "listening" or active["input"][0]:
                    raise Conflict("Switch the live session to keyboard input first.")
                language = active["language"]
            elif session is not None:
                raise Conflict("The live session ended. Your draft is still in the composer.")
            text = text.strip()
            pending = active.get("typed_pending") if active is not None else None
            if pending is None:
                return self.store.add_text(session, text, language)
            if pending.full():
                raise Conflict("Wait for the queued replies to play, then send your draft.")
            phrase = uuid4().hex
            self.store.add_text(session, text, language, phrase=phrase)
            pending.put_nowait((phrase, text, perf_counter()))
            return session

    def run(self, session, settings, task, stopped):
        active = self.current

        def emit(kind, **detail):
            with self.lock:
                if kind == "level":
                    if detail["route"] != "You hear":
                        self.current["level"] = detail["level"]
                        self.current["muted"] = detail["suppressed"]
                    return
                self.store.event(session, kind, **detail)
                if kind == "ready" and not stopped.is_set():
                    self.current["status"] = "listening"

        status = "failed"
        try:
            dubbing = settings["mode"] == "dub"
            voices = self.voice_options(settings) if dubbing and task == "session" else {}
            from airpods_bench import find_endpoint, refresh_audio_devices
            from airpods_call import check_audio, run_call, run_transcription, select_routes, single_session
            from airpods_translate import open_input
            from sounddevice import WasapiSettings

            with single_session():
                refresh_audio_devices()
                emit("start", message=("Checking Windows audio streams." if task == "check"
                                       else "Opening audio and loading offline models."))
                if stopped.is_set():
                    status = "stopped"
                    return
                device = select_routes() if dubbing else find_endpoint("input")[0]
                if task == "check":
                    if dubbing:
                        check_audio(device)
                    else:
                        with open_input(device, WasapiSettings(auto_convert=True)):
                            pass
                    status = "passed"
                    emit("check", message=("All four audio streams opened together." if dubbing
                                           else "The AirPods microphone opened successfully."))
                else:
                    if dubbing:
                        check_audio(device)
                    options = {key: settings[key] for key in ("language", "caller_language", "model",
                                                               "seconds", "pause", "denoise")}
                    if not dubbing:
                        options.pop("caller_language", None)
                    else:
                        options["typed_pending"] = active["typed_pending"]
                        options.update(voices)
                    runner = run_call if dubbing else run_transcription
                    runner(device, **options, stopped=stopped, emit=emit,
                           mic_allowed=lambda captured_at: self.mic_allowed(active, captured_at))
                    status = "stopped"
                    emit("stop", message="Session stopped.")
        except (VoiceConfigError, VoiceError, ServiceError) as error:
            details = {"customer_safe": True} if isinstance(self, CustomerBoard) else {}
            if isinstance(error, (ManagedVoiceError, ServiceError)):
                details["code"] = error.code
            emit("error", message=self.error_message(error), area="voice", **details)
        except Exception as error:
            details = {"customer_safe": True} if isinstance(self, CustomerBoard) else {}
            emit("error", message=self.error_message(error), **details)
        finally:
            with self.lock:
                try:
                    self.store.finish(session, status)
                finally:
                    self.current = None

    def state(self, selected, *, full=False):
        with self.lock:
            active = None
            if self.current:
                active = {key: self.current[key] for key in ("id", "status", "level", "muted")}
                active["input_mode"] = "mic" if self.current["input"][0] else "keyboard"
            recent = self.store.recent()
            session = selected or (active["id"] if active else (recent[0]["id"] if recent else None))
            report = self.store.report(session, recent_only=not full) if session else None
        languages = [{"code": code, "name": item.name, "aliases": item.aliases} for code, item in LANGUAGES.items()]
        return {"active": active, "recent": recent, "report": report, "defaults": DEFAULTS,
                "languages": languages, "clones": self.store.clones()}

    def busy(self):
        with self.lock:
            return self.current is not None

    def close(self):
        with self.lock:
            if self.current is not None:
                raise Conflict("Stop the session before closing the board.")
            self.closing = True


class CustomerStore:
    def __init__(self, path):
        self.saved = Store(path)
        self.temporary = Store(None, id_floor=PRIVATE_SESSION_START)

    def create(self, settings, task="session"):
        self.temporary.clear_history()
        store = self.saved if settings.get("save_transcripts") and task == "session" else self.temporary
        session = store.create(settings, task)
        if store is self.temporary:
            store.id_floor = session
        return session

    def _store(self, session):
        return self.temporary if session is None or session > PRIVATE_SESSION_START else self.saved

    def finish(self, session, status):
        self._store(session).finish(session, status)

    def event(self, session, kind, **detail):
        self._store(session).event(session, kind, **detail)

    def add_text(self, session, text, language, *, phrase=None):
        store = self._store(session)
        entry = store.add_text(session, text, language, phrase=phrase)
        if store is self.temporary:
            store.id_floor = max(store.id_floor, entry)
        return entry

    def recent(self):
        return self.saved.recent()

    def report(self, session, *, recent_only=False):
        return self._store(session).report(session, recent_only=recent_only)

    def clear_history(self):
        self.saved.clear_history()
        self.temporary.clear_history()

    def clones(self):
        return []

    def close(self):
        self.temporary.close()


def public_session(session):
    return session | {"settings": {key: val for key, val in session["settings"].items()
                                    if key in CUSTOMER_SETTINGS}}


def customer_report(report, *, diagnostics=False):
    if report is None:
        return None
    fields = {"kind", "at", "id", "route", "message"}
    if not diagnostics:
        fields.update(("phrase", "spoken", "translation", "source", "target", "code"))
    events = []
    for event in report["events"]:
        if diagnostics and event["kind"] in ("phrase", "typed", "typed_translation", "playback"):
            continue
        public = {key: value for key, value in event.items() if key in fields}
        if event["kind"] in ("warning", "error") and (diagnostics or event.get("customer_safe") is not True):
            public["message"] = "Translation encountered a problem. Check audio and try again."
            public.pop("code", None)
        elif event["kind"] == "start":
            public["message"] = "Getting Pilingual ready."
        events.append(public)
    public = {"session": public_session(report["session"]), "truncated": report["truncated"],
              "opened": report["opened"], "events": events}
    if diagnostics:
        public["metrics"] = report["metrics"]
    return public


class CustomerBoard(Board):
    def __init__(self, store, service):
        super().__init__(store)
        self.service = service
        self.account_lock = Lock()

    def start(self, settings, task):
        with self.account_lock:
            return self.start_for_account(settings, task)

    def start_for_account(self, settings, task):
        if task == "session":
            account = self.service.account()
            if not account:
                raise ServiceError("Sign in to this PC first.", 401, "device_revoked")
            if account.get("licenseStatus") == "expired":
                raise ServiceError("Your Pilingual license has expired.", 403, "license_expired")
            if settings["mode"] == "dub" and settings["customerVoice"] != "offline":
                if account.get("voiceActive") is not True:
                    raise ServiceError("Managed voice is unavailable. Choose Offline voice.", 403, "voice_inactive")
                if account.get("remainingBytes", 0) <= 0:
                    raise ServiceError("Your shared voice allowance is used up. Choose Offline voice.", 429,
                                       "voice_limit_reached")
        return super().start(settings, task)

    def replace_activation(self, operation):
        with self.account_lock:
            if self.busy():
                raise Conflict("Stop translation before switching the account on this PC.")
            return operation()

    def voice_options(self, settings):
        options = {"print_transcript": False}
        choice = settings["customerVoice"]
        if choice == "offline":
            return options
        call_id = uuid4().hex
        return options | {"outgoing_cloud": ManagedCallVoice(self.service, call_id, choice),
                          "incoming_cloud": ManagedCallVoice(self.service, call_id, "standard")}

    def error_message(self, error):
        if isinstance(error, (VoiceError, ServiceError)):
            return str(error)
        message = str(error)
        if message.startswith("Expected one AirPods"):
            return "Connect your AirPods and enable their microphone and speaker in Windows Sound."
        if "same Windows sample rate" in message:
            return "The Hi-Fi Cable input and output need matching rates. See Help for audio setup."
        if message.startswith("Two-way mode needs") or message.startswith("Expected one CABLE"):
            return "A Windows audio cable is missing. See Help for audio setup."
        if message.startswith("Another translator is running"):
            return "Stop translation in the other Pilingual window first."
        return "Couldn’t start translation. Run Check audio or open Help."

    def state(self, selected, *, full=False):
        with self.lock:
            temporary = self.store.temporary.recent()
            if selected is None and self.current is None and temporary:
                selected = temporary[0]["id"]
        value = super().state(selected, full=full)
        value["defaults"] = {key: val for key, val in customer_settings({}).items()
                             if key in CUSTOMER_SETTINGS}
        value["recent"] = [public_session(session) for session in value["recent"]]
        value["report"] = customer_report(value["report"])
        return value

    def clear_history(self):
        with self.lock:
            if self.current is not None:
                raise Conflict("Stop translation before deleting your history.")
            self.store.clear_history()

    def preview(self, body):
        language = body.get("language")
        voice_id = body.get("voiceId")
        if not isinstance(language, str) or language not in LANGUAGES or not valid_clone_id(voice_id):
            raise ValueError("Choose a language and voice to preview.")
        line = PREVIEW_LINES[LANGUAGES[language].model_code]
        if self.busy():
            raise Conflict("Stop translation before previewing a voice.")
        if voice_id == "offline":
            from airpods_translate import load_voice, prepare_voice, synthesize
            pcm, rate = synthesize(line, load_voice(prepare_voice(language, prefer_cached=True)))
        else:
            pcm = b"".join(self.service.stream(line, language, voice_id, uuid4().hex, Event()))
            rate = PCM_RATE
        output = io.BytesIO()
        with wave.open(output, "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            wav.writeframes(pcm)
        return output.getvalue()


class Handler(BaseHTTPRequestHandler):
    timeout = 10

    def log_message(self, format, *args):
        pass

    def reply(self, status, body, mime, *, filename=None):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; media-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'")
        if filename:
            self.send_header("Content-Disposition", f'attachment; filename="{filename}"')
        self.end_headers()
        self.wfile.write(body)

    def json(self, status, value, *, filename=None):
        self.reply(status, json.dumps(value, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8", filename=filename)

    @property
    def host(self):
        return f"127.0.0.1:{self.server.server_port}"

    def verify_host(self):
        if self.headers.get("Host") != self.host:
            self.json(HTTPStatus.FORBIDDEN, {"error": "Open the board on its local address."})
            return False
        return True

    def do_GET(self):
        if not self.verify_host():
            return
        url = urlsplit(self.path)
        board = self.server.board
        customer = isinstance(board, CustomerBoard)
        files = {"/": ("index.html", "text/html; charset=utf-8"),
                 "/board.css": ("board.css", "text/css; charset=utf-8"),
                 "/board.js": ("board.js", "text/javascript; charset=utf-8"),
                 "/pilingual-logo.png": ("pilingual-logo.png", "image/png"),
                 "/earbuds.png": ("earbuds.png", "image/png")}
        if customer:
            files.update({"/": ("customer.html", "text/html; charset=utf-8"),
                          "/customer.css": ("customer.css", "text/css; charset=utf-8"),
                          "/customer.js": ("customer.js", "text/javascript; charset=utf-8")})
            files.pop("/board.js")
        if url.path in files:
            name, mime = files[url.path]
            self.reply(HTTPStatus.OK, (UI / name).read_bytes(), mime)
            return
        if url.path == "/api/instance":
            self.json(HTTPStatus.OK, instance(customer))
            return
        if customer and url.path == "/api/audio/setup":
            import sounddevice
            from airpods_bench import find_endpoint, refresh_audio_devices
            # Device enumeration is cached at PortAudio initialization. Never
            # reinitialize it during a live call or an in-progress audio check.
            with board.lock:
                if board.current is None:
                    refresh_audio_devices()
                checks = []
                for label, endpoints in (
                    ("AirPods", (("input", "AirPods"), ("output", "AirPods"))),
                    ("VB-CABLE", (("output", "CABLE Input"), ("input", "CABLE Output"))),
                    ("Hi-Fi Cable", (("output", "Hi-Fi Cable Input"), ("input", "Hi-Fi Cable Output"))),
                ):
                    try:
                        for direction, name in endpoints:
                            find_endpoint(direction, name)
                        ready = True
                    except (RuntimeError, sounddevice.PortAudioError):
                        ready = False
                    checks.append({"name": label, "ready": ready})
            self.json(HTTPStatus.OK, {"devices": checks, "ready": all(item["ready"] for item in checks)})
            return
        if customer and url.path == "/api/account":
            try:
                self.json(HTTPStatus.OK, board.service.account())
            except ServiceError as error:
                self.json(error.status, {"error": str(error), "code": error.code})
            return
        if customer and url.path == "/api/desktop/pending":
            self.json(HTTPStatus.OK, board.service.pending_sign_in())
            return
        try:
            query = parse_qs(url.query)
            selected = int(query["session"][0]) if "session" in query else None
            if selected is not None and not 0 < selected < 2**63:
                raise ValueError
        except ValueError:
            self.json(HTTPStatus.BAD_REQUEST, {"error": "Invalid session."})
            return
        if url.path == "/api/state":
            self.json(HTTPStatus.OK, board.state(selected, full=query.get("full") == ["1"]))
        elif url.path == "/api/report" and selected:
            report = board.store.report(selected, recent_only=customer)
            if customer:
                report = customer_report(report, diagnostics=True)
            if report:
                self.json(HTTPStatus.OK, report, filename=f"pilingual-session-{selected}.json")
            else:
                self.json(HTTPStatus.NOT_FOUND, {"error": "Session not found."})
        else:
            self.json(HTTPStatus.NOT_FOUND, {"error": "Page not found."})

    def do_POST(self):
        if not self.verify_host():
            return
        if self.headers.get("Origin") != "http://" + self.host:
            self.json(HTTPStatus.FORBIDDEN, {"error": "Start this action from the control board."})
            return
        url = urlsplit(self.path)
        board = self.server.board
        customer = isinstance(board, CustomerBoard)
        upload = not customer and url.path == "/api/voice-clones"
        if self.headers.get_content_type() != ("application/octet-stream" if upload else "application/json"):
            self.json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Unexpected request format."})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if upload:
                self.upload_clone(parse_qs(url.query), length)
                return
            limit = 4 * ((MAX_CLONE_BYTES + 2) // 3) + 8192 if customer and url.path == "/api/voices" else 8192
            if not 0 < length <= limit:
                raise ValueError("Invalid request size.")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("Expected a JSON object.")
            if self.path in ("/api/start", "/api/check"):
                task = "check" if self.path == "/api/check" else "session"
                settings = customer_settings(body.get("settings", body)) if customer else validate_settings(body)
                session = board.start(settings, task)
                self.json(HTTPStatus.ACCEPTED, {"session": session})
            elif self.path == "/api/stop":
                board.stop()
                self.json(HTTPStatus.ACCEPTED, {})
            elif self.path == "/api/input":
                board.set_input(body.get("session"), body.get("mode"))
                self.json(HTTPStatus.OK, {})
            elif self.path == "/api/text":
                session = board.add_text(body.get("text"), body.get("language"),
                                         session=body.get("session"))
                self.json(HTTPStatus.CREATED, {"session": session})
            elif self.path == "/api/voice-clones/refresh" and not customer:
                provider, voice_id = body.get("provider"), body.get("id")
                if provider not in tuple(PROVIDERS) or not valid_clone_id(voice_id):
                    raise ValueError("Choose a valid voice clone to refresh.")
                self.json(HTTPStatus.OK, board.refresh_clone(provider, voice_id))
            elif self.path == "/api/quit":
                board.close()
                self.json(HTTPStatus.OK, {})
                Thread(target=self.server.shutdown, daemon=True).start()
            elif customer:
                self.customer_action(url.path, body)
            else:
                self.json(HTTPStatus.NOT_FOUND, {"error": "Action not found."})
        except Conflict as error:
            self.json(HTTPStatus.CONFLICT, {"error": str(error)})
        except ServiceError as error:
            self.json(error.status, {"error": str(error), "code": error.code})
        except VoiceError as error:
            self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        except ValueError as error:
            self.json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        except (OSError, KeyError, TypeError):
            if not customer:
                raise
            self.json(HTTPStatus.BAD_GATEWAY, {"error": "Pilingual couldn’t complete the request. Try again."})

    def customer_action(self, path, body):
        board = self.server.board
        service = board.service
        if path in ("/api/activate", "/api/checkout", "/api/desktop/start") and body.get("agreementVersion") != AGREEMENT_VERSION:
            raise ValueError("Read and accept the current user agreement to continue.")
        if path == "/api/desktop/start":
            value = board.replace_activation(lambda: service.start_sign_in(body))
        elif path == "/api/desktop/claim":
            value = board.replace_activation(service.claim_sign_in)
        elif path == "/api/activate":
            value = board.replace_activation(lambda: service.activate(body))
        elif path == "/api/checkout":
            value = service.checkout(body)
        elif path == "/api/checkout/claim":
            value = board.replace_activation(service.claim)
        elif path == "/api/checkout/quote":
            value = service.request("/v1/checkout/quote", body, authenticated=False)
        elif path == "/api/history/clear":
            board.clear_history()
            value = {}
        elif path == "/api/audio/settings":
            webbrowser.open("ms-settings:sound")
            value = {}
        elif path == "/api/preview":
            self.reply(HTTPStatus.OK, board.preview(body), "audio/wav")
            return
        elif path in {"/api/voices", "/api/voices/refresh", "/api/voices/delete", "/api/devices/revoke",
                      "/api/devices/code", "/api/billing"}:
            value = service.request("/v1" + path.removeprefix("/api"), body)
        else:
            self.json(HTTPStatus.NOT_FOUND, {"error": "Action not found."})
            return
        self.json(HTTPStatus.OK, value)

    def upload_clone(self, query, length):
        provider = query.get("provider", [""])[0]
        name = query.get("name", [""])[0].strip()
        extension = query.get("format", [""])[0].lower()
        if provider not in PROVIDERS or not 1 <= len(name) <= 80 or not name.isprintable():
            raise ValueError("Choose a provider and enter a voice name up to 80 characters.")
        if query.get("consent") != ["yes"]:
            raise ValueError("Confirm you have permission to clone this voice.")
        if extension not in CLONE_FORMATS or not 0 < length <= MAX_CLONE_BYTES:
            raise ValueError("Choose an MP3, WAV, or M4A file up to 10 MB.")
        audio = self.rfile.read(length)
        if len(audio) != length:
            raise ValueError("The audio upload was incomplete.")
        clone = create_clone(provider, name, ("sample" + extension, audio, CLONE_FORMATS[extension]))
        self.server.board.store.save_clone(clone)
        self.json(HTTPStatus.CREATED, clone)


def instance(customer):
    return INSTANCE | {"edition": "customer"} if customer else INSTANCE


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--data-dir", type=Path, default=DATA)
    parser.add_argument("--customer", action="store_true")
    parser.add_argument("--service-url", default=os.getenv("PILINGUAL_SERVICE_URL", ""))
    args = parser.parse_args()
    port = args.port if args.port is not None else (8766 if args.customer else 8765)
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = sys.stdout

    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    except OSError:
        url = f"http://127.0.0.1:{port}"
        try:
            with urlopen(url + "/api/instance", timeout=2) as response:
                if json.loads(response.read(512)) == instance(args.customer) and not args.no_browser:
                    webbrowser.open(url)
                    return
        except (OSError, URLError, ValueError):
            pass
        raise
    with server:
        if args.customer:
            service = CustomerService(args.service_url, WindowsVault(args.data_dir / "activation.bin"))
            server.board = CustomerBoard(CustomerStore(args.data_dir / "customer-board.sqlite3"), service)
        else:
            server.board = Board(Store(args.data_dir / "control-board.sqlite3"))
        url = f"http://127.0.0.1:{server.server_port}"
        print(url, flush=True)
        if not args.no_browser:
            Thread(target=webbrowser.open, args=(url,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            if server.board.busy():
                server.board.stop()
                while server.board.busy():
                    Event().wait(0.1)
        finally:
            server.board.store.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if Path(sys.executable).stem.lower() == "pythonw":
            ctypes.windll.user32.MessageBoxW(None, str(error), "Pilingual", 0x10)
        else:
            raise

