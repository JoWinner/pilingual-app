from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from managed_voice import VoiceUsage, Reservation, voice_model_at


class VoiceUsageTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'usage.sqlite3'
        self.usage = VoiceUsage(self.path)

    def test_company_uses_utf8_bytes_across_all_requests(self):
        self.assertEqual(self.usage.reserve('company', 'nov', 'pc1-turn', '界' * 199_999),
                         Reservation.RESERVED)
        self.assertEqual(VoiceUsage(self.path).reserve('company', 'nov', 'pc2-turn', 'éé'),
                         Reservation.LIMIT_REACHED)
        self.assertEqual(self.usage.reserve('company', 'nov', 'pc2-next-turn', '界'),
                         Reservation.RESERVED)
        self.assertEqual(self.usage.remaining('company', 'nov'), 0)
        self.assertEqual(self.usage.remaining('other-company', 'nov'), 600_000)
        self.assertEqual(self.usage.remaining('company', 'dec'), 600_000)

    def test_parallel_requests_cannot_both_spend_last_bytes(self):
        self.usage.reserve('company', 'nov', 'first', 'a' * 599_997)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(
                lambda key: self.usage.reserve('company', 'nov', key, '界'),
                ('pc1-turn', 'pc2-turn'),
            ))
        self.assertCountEqual(results, [Reservation.RESERVED, Reservation.LIMIT_REACHED])

    def test_duplicate_request_cannot_be_sent_again_even_in_a_new_cycle(self):
        self.assertEqual(self.usage.reserve('company', 'nov', 'turn', 'hello'), Reservation.RESERVED)
        self.assertEqual(self.usage.reserve('company', 'nov', 'turn', 'hello'), Reservation.DUPLICATE)
        self.assertEqual(self.usage.reserve('company', 'dec', 'turn', 'hello'), Reservation.DUPLICATE)
        self.assertEqual(self.usage.remaining('company', 'nov'), 599_995)
        self.assertEqual(self.usage.remaining('company', 'dec'), 600_000)

    def test_confirmed_unbilled_request_returns_allowance_once(self):
        self.usage.reserve('company', 'nov', 'turn', 'hello')
        self.assertFalse(self.usage.release_unbilled('other-company', 'turn'))
        self.assertTrue(self.usage.release_unbilled('company', 'turn'))
        self.assertFalse(self.usage.release_unbilled('company', 'turn'))
        self.assertEqual(self.usage.remaining('company', 'nov'), 600_000)
        self.assertEqual(self.usage.reserve('company', 'nov', 'turn', 'hello'), Reservation.DUPLICATE)

    def test_model_switch_does_not_reset_company_usage(self):
        switch = datetime(2026, 11, 30, tzinfo=timezone.utc)
        self.assertEqual(voice_model_at(switch - timedelta(microseconds=1)), 'drama-3')
        self.usage.reserve('company', 'nov', 'before-switch', 'hello')
        self.assertEqual(voice_model_at(switch), 's2.1-pro')
        self.usage.reserve('company', 'nov', 'after-switch', 'hello')
        self.assertEqual(self.usage.remaining('company', 'nov'), 599_990)

    def test_model_selection_requires_a_timezone(self):
        with self.assertRaises(ValueError):
            voice_model_at(datetime(2026, 11, 30))
