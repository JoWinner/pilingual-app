
"""Run the local πlingual control board and persist session events."""
import argparse
import ctypes
import json
import os
import sqlite3
import sys
import webbrowser
from contextlib import closing, contextmanager
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from queue import Queue
from statistics import median
from threading import Event, Lock, Thread
from time import perf_counter, time
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen
from uuid import uuid4

from languages import LANGUAGES, default_caller
from voice_providers import (
    CLONE_FORMATS, MAX_CLONE_BYTES, PROVIDERS, VoiceConfigError, VoiceError,
    clone_status, create_clone, load_cloud_voice, valid_clone_id,
)

UI = Path(__file__).resolve().with_name("board")
DATA = Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Pi-lingual"
DEFAULTS = {"mode": "dub", "language": "en", "caller_language": "zh", "model": "base", "seconds": 20,
            "pause": 0.9, "denoise": False, "voice_provider": "local", "voice_clone": ""}
INSTANCE = {"app": "pilingual-control-board", "version": 1}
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


class Store:
    def __init__(self, path):
        self.path = path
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
                "INSERT INTO sessions (started, task, status, settings) VALUES (?, ?, ?, ?)",
                (time(), task, "in progress", json.dumps(settings)),
            ).lastrowid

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
                        INSERT INTO sessions (started, task, status, settings)
                        VALUES (?, 'text', 'saved', ?)
                    """, (time(), json.dumps(settings))).lastrowid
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
            provider = settings.get("voice_provider", "local")
            outgoing_cloud = incoming_cloud = None
            if dubbing and task == "session" and provider != "local":
                outgoing_cloud, incoming_cloud = self.call_voices(settings)
            from airpods_bench import find_endpoint
            from airpods_call import check_audio, run_call, run_transcription, select_routes, single_session
            from airpods_translate import open_input
            from sounddevice import WasapiSettings

            with single_session():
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
                    options = {key: value for key, value in settings.items()
                               if key not in ("mode", "voice_provider", "voice_clone")}
                    if not dubbing:
                        options.pop("caller_language", None)
                    else:
                        options["typed_pending"] = active["typed_pending"]
                    if outgoing_cloud is not None:
                        options.update(outgoing_cloud=outgoing_cloud, incoming_cloud=incoming_cloud)
                    runner = run_call if dubbing else run_transcription
                    runner(device, **options, stopped=stopped, emit=emit,
                           mic_allowed=lambda captured_at: self.mic_allowed(active, captured_at))
                    status = "stopped"
                    emit("stop", message="Session stopped. Transcript and activity saved locally.")
        except (VoiceConfigError, VoiceError) as error:
            emit("error", message=str(error), area="voice")
        except Exception as error:
            emit("error", message=str(error) or type(error).__name__)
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
                         "default-src 'self'; base-uri 'none'; frame-ancestors 'none'")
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
        files = {"/": ("index.html", "text/html; charset=utf-8"),
                 "/board.css": ("board.css", "text/css; charset=utf-8"),
                 "/board.js": ("board.js", "text/javascript; charset=utf-8"),
                 "/pilingual-logo.png": ("pilingual-logo.png", "image/png"),
                 "/earbuds.png": ("earbuds.png", "image/png")}
        if url.path in files:
            name, mime = files[url.path]
            self.reply(HTTPStatus.OK, (UI / name).read_bytes(), mime)
            return
        if url.path == "/api/instance":
            self.json(HTTPStatus.OK, INSTANCE)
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
            self.json(HTTPStatus.OK, self.server.board.state(selected, full=query.get("full") == ["1"]))
        elif url.path == "/api/report" and selected:
            report = self.server.board.store.report(selected)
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
        upload = url.path == "/api/voice-clones"
        if self.headers.get_content_type() != ("application/octet-stream" if upload else "application/json"):
            self.json(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, {"error": "Unexpected request format."})
            return
        board = self.server.board
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if upload:
                self.upload_clone(parse_qs(url.query), length)
                return
            if not 0 < length <= 8192:
                raise ValueError("Invalid request size.")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("Expected a JSON object.")
            if self.path in ("/api/start", "/api/check"):
                task = "check" if self.path == "/api/check" else "session"
                session = board.start(validate_settings(body), task)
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
            elif self.path == "/api/voice-clones/refresh":
                provider, voice_id = body.get("provider"), body.get("id")
                if provider not in tuple(PROVIDERS) or not valid_clone_id(voice_id):
                    raise ValueError("Choose a valid voice clone to refresh.")
                self.json(HTTPStatus.OK, board.refresh_clone(provider, voice_id))
            elif self.path == "/api/quit":
                board.close()
                self.json(HTTPStatus.OK, {})
                Thread(target=self.server.shutdown, daemon=True).start()
            else:
                self.json(HTTPStatus.NOT_FOUND, {"error": "Action not found."})
        except Conflict as error:
            self.json(HTTPStatus.CONFLICT, {"error": str(error)})
        except VoiceError as error:
            self.json(HTTPStatus.BAD_GATEWAY, {"error": str(error)})
        except ValueError as error:
            self.json(HTTPStatus.BAD_REQUEST, {"error": str(error)})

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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--data-dir", type=Path, default=DATA)
    args = parser.parse_args()
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")
    if sys.stderr is None:
        sys.stderr = sys.stdout

    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError:
        url = f"http://127.0.0.1:{args.port}"
        try:
            with urlopen(url + "/api/instance", timeout=2) as response:
                if json.loads(response.read(512)) == INSTANCE and not args.no_browser:
                    webbrowser.open(url)
                    return
        except (OSError, URLError, ValueError):
            pass
        raise
    with server:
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


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        if Path(sys.executable).stem.lower() == "pythonw":
            ctypes.windll.user32.MessageBoxW(None, str(error), "Pilingual", 0x10)
        else:
            raise

