"""Python plate parser: shared vectors + exact parity with the TypeScript original."""

from __future__ import annotations

import json
import random
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from controlpark_anpr.plates import format_plate, match_plate, normalize_plate, parse_plate, plate_distance

ROOT = Path(__file__).resolve().parents[2]
VECTORS = json.loads((ROOT / "test-vectors" / "plates.json").read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", VECTORS, ids=[repr(c["raw"]) for c in VECTORS])
def test_shared_vectors(case: dict[str, Any]) -> None:
    parsed = parse_plate(case["raw"])
    if case["normalized"] is None:
        assert parsed is None
        return
    assert parsed is not None
    assert parsed.normalized == case["normalized"]
    assert parsed.year == case.get("year")
    assert parsed.region == case.get("region")
    assert parsed.corrections == case.get("corrections", 0)


def test_format_and_distance_and_match() -> None:
    assert format_plate(parse_plate("MNA 06 1234")) == "MNA-06-1234"  # type: ignore[arg-type]
    assert plate_distance("MNB-1234", "MN8-1234") == 0.5
    assert plate_distance("MNA-1234", "MNA1234") == 0
    assert match_plate("LEA-5G78", ["MNA-1234", "LEA-5678"]) is not None
    assert match_plate("MNA-1235", ["MNA-1234", "MNA-1236"]) is None
    assert normalize_plate("mna 1234") == "MNA-1234"


def _random_inputs(n: int, seed: int) -> list[str]:
    rng = random.Random(seed)
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" * 3 + "OIZSBGQDLU01258 -\n·/" + "۰۱۲۳۴۵۶۷۸۹"
    words = ["PUNJAB", "SINDH", "ICT", "KPK", "OF", "GOVT", "AJK", "MULTAN", "PAKISTAN"]
    out = []
    for _ in range(n):
        parts = ["".join(rng.choice(alphabet) for _ in range(rng.randint(0, 9)))]
        if rng.random() < 0.3:
            parts.insert(rng.randint(0, 1), rng.choice(words))
        if rng.random() < 0.3:
            parts.append(str(rng.choice([6, 12, 2015, 1998])))
        out.append(" ".join(parts) if rng.random() < 0.7 else "".join(parts).lower())
    return out


@pytest.mark.integration
@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_exact_parity_with_typescript_parser() -> None:
    # Real OCR output seen in Phase 2 (year blocks merged into the number, dropped characters, odd spacing)
    # plus the shared vectors and random noise: the two parsers must agree on every one of them.
    observed = ["LEE1655", "RIL17105", "LED13300", "GAM13005", "RIT1147", "NII302", "LOP7818", "10D43311",
                "LBT7431", "EHF8055", "ACW8393", "BHP06", "RNM334", "LEE 16 5855", "RIS 08 2355", "MII 16 302",
                "LET-11-2817", "  lea   1234  ", "AAW430SINDH", "ICT ISLAMABAD AVA 613", "PUNJAB MNL 8185",
                "", "-", "12", "ABCD", "ABCD12345", "L E A 1 2 3 4", "LEA\t1234", "lea1234\n"]
    raws = [c["raw"] for c in VECTORS] + observed + _random_inputs(600, seed=20260919)
    rng = random.Random(7)
    pairs = [[rng.choice(raws), rng.choice(raws)] for _ in range(200)]
    oracle = Path(__file__).with_name("ts_plate_oracle.mjs")
    result = subprocess.run(
        ["node", str(oracle)], input=json.dumps({"raws": raws, "pairs": pairs}), capture_output=True, text=True, encoding="utf-8", timeout=60, check=True,
    )
    reference = json.loads(result.stdout)
    mismatches = []
    for raw, ts in zip(raws, reference["parsed"], strict=True):
        py = parse_plate(raw)
        py_dict = None if py is None else {"normalized": py.normalized, "letters": py.letters, "digits": py.digits, "year": py.year, "region": py.region, "corrections": py.corrections}
        if py_dict != ts:
            mismatches.append((raw, py_dict, ts))
    assert not mismatches, f"{len(mismatches)} parse mismatches, first: {mismatches[:3]}"
    for (a, b), ts_distance in zip(pairs, reference["distances"], strict=True):
        assert plate_distance(a, b) == ts_distance, (a, b)
