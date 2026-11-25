from unittest import TestCase

from scripts import benchmark_dubbing as bench


class DeadlineTest(TestCase):
    def test_counts_delayed_missing_and_unintelligible_clauses_in_deadline(self):
        clauses = [
            bench.Clause("early", "To caller", "continuous", 24_000, 36_000),
            bench.Clause("late", "To caller", "continuous", 48_000, 60_000),
            bench.Clause("missing", "To caller", "continuous", 72_000, 84_000),
            bench.Clause("wrong", "To caller", "continuous", 96_000, 108_000),
        ]
        report = bench.score(clauses, {
            "early": bench.Render(48_000, True),
            "late": bench.Render(99_000, True),
            "wrong": bench.Render(108_000, False),
        }, sample_rate=24_000)
        group = report["groups"]["To caller"]["continuous"]
        self.assertEqual(group["eligible"], 4)
        self.assertEqual(group["within_deadline"], 1)
        self.assertEqual(group["deadline_rate"], .25)
        self.assertEqual(group["p95_ms"], 2125)
        self.assertEqual([row["outcome"] for row in report["clauses"]],
                         ["on_time", "late", "missing", "unintelligible"])
        self.assertEqual(report["clauses"][0]["before_source_end"], False)

    def test_uses_source_end_for_short_turns_and_an_inclusive_deadline(self):
        clause = bench.Clause("short", "You hear", "short", 12_000, 24_000)
        report = bench.score([clause], {"short": bench.Render(72_000, True)}, sample_rate=24_000)
        self.assertEqual(report["clauses"][0]["delay_ms"], 2000)
        self.assertEqual(report["clauses"][0]["outcome"], "on_time")
        self.assertEqual(report["groups"]["You hear"]["short"]["deadline_rate"], 1)
