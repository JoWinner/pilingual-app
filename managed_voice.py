"""Model scheduling and persistent usage accounting for managed voice."""

from contextlib import closing
from datetime import datetime, timezone
from enum import Enum, auto
from pathlib import Path
import sqlite3


MONTHLY_VOICE_BYTES = 600_000
MODEL_SWITCH_AT = datetime(2026, 11, 30, tzinfo=timezone.utc)


def voice_model_at(call_started_at: datetime) -> str:
    """Choose the model once when an authenticated call starts."""
    if call_started_at.utcoffset() is None:
        raise ValueError('Call start must include a timezone.')
    return 'drama-3' if call_started_at < MODEL_SWITCH_AT else 's2.1-pro'


class Reservation(Enum):
    RESERVED = auto()
    DUPLICATE = auto()
    LIMIT_REACHED = auto()


class VoiceUsage:
    """Reserve bytes before sending text to Fish. Company and cycle IDs come from the server."""

    def __init__(self, path: Path):
        self.path = path
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS voice_requests (
                    company_id TEXT NOT NULL,
                    cycle_id TEXT NOT NULL,
                    request_id TEXT NOT NULL,
                    byte_count INTEGER NOT NULL CHECK (byte_count > 0),
                    released INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (company_id, request_id)
                );
                CREATE INDEX IF NOT EXISTS active_voice_usage
                    ON voice_requests (company_id, cycle_id) WHERE released = 0;
            ''')

    @staticmethod
    def _remaining(db: sqlite3.Connection, company_id: str, cycle_id: str) -> int:
        used, = db.execute('''
            SELECT COALESCE(SUM(byte_count), 0)
            FROM voice_requests WHERE company_id = ? AND cycle_id = ? AND released = 0
        ''', (company_id, cycle_id)).fetchone()
        return MONTHLY_VOICE_BYTES - used

    def remaining(self, company_id: str, cycle_id: str) -> int:
        with closing(sqlite3.connect(self.path)) as db:
            return self._remaining(db, company_id, cycle_id)

    def reserve(self, company_id: str, cycle_id: str, request_id: str, text: str) -> Reservation:
        size = len(text.encode('utf-8'))
        if size == 0:
            raise ValueError('Voice requests must contain text.')

        with closing(sqlite3.connect(self.path)) as db, db:
            # Lock the write transaction before reading the shared balance.
            db.execute('BEGIN IMMEDIATE')
            existing = db.execute('''
                SELECT 1 FROM voice_requests WHERE company_id = ? AND request_id = ?
            ''', (company_id, request_id)).fetchone()
            if existing:
                return Reservation.DUPLICATE
            if size > self._remaining(db, company_id, cycle_id):
                return Reservation.LIMIT_REACHED
            db.execute('''
                INSERT INTO voice_requests (company_id, cycle_id, request_id, byte_count)
                VALUES (?, ?, ?, ?)
            ''', (company_id, cycle_id, request_id, size))
        return Reservation.RESERVED

    def release_unbilled(self, company_id: str, request_id: str) -> bool:
        """Restore bytes only when the server confirms Fish did not bill the attempt."""
        with closing(sqlite3.connect(self.path)) as db, db:
            result = db.execute('''
                UPDATE voice_requests SET released = 1
                WHERE company_id = ? AND request_id = ? AND released = 0
            ''', (company_id, request_id))
            return result.rowcount == 1
