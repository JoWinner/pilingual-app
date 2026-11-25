"""Score translated speech annotated on the same sample clock as its source."""

import argparse
import json
from dataclasses import asdict, dataclass
from math import ceil
from pathlib import Path
from statistics import median


@dataclass(frozen=True)
class Clause:
    id: str
    direction: str
    kind: str
    context_sample: int
    source_end_sample: int


@dataclass(frozen=True)
class Render:
    sample: int
    intelligible: bool


def score(clauses: list[Clause], rendered: dict[str, Render], *, sample_rate: int) -> dict:
    if type(sample_rate) is not int or sample_rate <= 0:
        raise ValueError("Sample rate must be a positive integer.")
    ids = {clause.id for clause in clauses}
    if len(ids) != len(clauses) or rendered.keys() - ids:
        raise ValueError("Use unique clause IDs and annotate only known clauses.")

    rows = []
    grouped = {}
    for clause in clauses:
        if (clause.kind not in {"short", "continuous"}
                or not 0 <= clause.context_sample <= clause.source_end_sample):
            raise ValueError(f"Invalid source alignment for {clause.id}.")
        render = rendered.get(clause.id)
        onset = render.sample if render else None
        if onset is not None and onset < 0:
            raise ValueError(f"Invalid render alignment for {clause.id}.")
        anchor = clause.source_end_sample if clause.kind == "short" else clause.context_sample
        audible = render is not None and render.intelligible
        elapsed = onset - anchor if audible else None
        if render is None:
            outcome = "missing"
        elif not audible:
            outcome = "unintelligible"
        elif elapsed > 2 * sample_rate:
            outcome = "late"
        else:
            outcome = "on_time"
        row = asdict(clause) | {
            "render_sample": onset,
            "delay_ms": round(elapsed * 1000 / sample_rate, 2) if audible else None,
            "source_end_to_render_ms": round((onset - clause.source_end_sample) * 1000 / sample_rate, 2)
            if audible else None,
            "before_source_end": onset < clause.source_end_sample if audible else False,
            "outcome": outcome,
        }
        rows.append(row)
        grouped.setdefault(clause.direction, {}).setdefault(clause.kind, []).append(row)

    groups = {}
    for direction, kinds in grouped.items():
        groups[direction] = {}
        for kind, entries in kinds.items():
            delays = sorted(row["delay_ms"] for row in entries if row["delay_ms"] is not None)
            on_time = sum(row["outcome"] == "on_time" for row in entries)
            groups[direction][kind] = {
                "eligible": len(entries),
                "rendered": len(delays),
                "within_deadline": on_time,
                "deadline_rate": round(on_time / len(entries), 4),
                "p50_ms": median(delays) if delays else None,
                "p95_ms": delays[ceil(len(delays) * .95) - 1] if delays else None,
                "deadline_gate": on_time * 100 >= len(entries) * 95,
            }
    return {"sample_rate": sample_rate, "clauses": rows, "groups": groups}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path, help="JSON with sample_rate, clauses and rendered annotations")
    options = parser.parse_args()
    manifest = json.loads(options.manifest.read_text(encoding="utf-8"))
    result = score([Clause(**row) for row in manifest["clauses"]],
                   {key: Render(**row) for key, row in manifest["rendered"].items()},
                   sample_rate=manifest["sample_rate"])
    print(json.dumps(result, ensure_ascii=True, indent=2))


if __name__ == "__main__":
    main()
