"""Metric primitives, checked against values documented in the metric definitions."""

from __future__ import annotations

import pytest

from controlpark_anpr.metrics import Rate, gate_outcome, greedy_match, percentile, wilson_interval
from controlpark_anpr.stages import Box


def test_wilson_matches_evaluation_plan_values() -> None:
    assert wilson_interval(54, 60) == pytest.approx((0.7985, 0.9534), abs=5e-5)  # §2 illustration
    assert wilson_interval(73, 73)[0] == pytest.approx(0.95001, abs=5e-6)  # type: ignore[index]
    assert wilson_interval(72, 72)[0] == pytest.approx(0.94935, abs=5e-6)  # type: ignore[index]
    assert wilson_interval(22, 22)[0] == pytest.approx(0.85135, abs=5e-6)  # type: ignore[index]
    assert wilson_interval(0, 0) is None


def test_gate_outcomes_follow_section_8_2() -> None:
    assert gate_outcome(Rate(73, 73), 0.95) == "PASS"
    assert gate_outcome(Rate(72, 72), 0.95) == "INCONCLUSIVE"  # 100% but too few observations
    assert gate_outcome(Rate(10, 100), 0.95) == "FAIL"
    assert gate_outcome(Rate(0, 0), 0.95) == "NO DATA"


def test_greedy_match_is_one_to_one_highest_iou_first() -> None:
    truth = [Box(0, 0, 10, 10), Box(20, 0, 30, 10)]
    predicted = [Box(1, 0, 11, 10), Box(0, 0, 10, 10), Box(100, 100, 110, 110)]
    assert sorted(greedy_match(truth, predicted)) == [(0, 1)]  # (0,0) loses to the exact box; nothing overlaps truth 1
    assert greedy_match(truth, predicted, iou_threshold=0.9) == [(0, 1)]


def test_percentile_nearest_rank() -> None:
    values = list(range(1, 101))
    assert percentile(values, 50) == 50 and percentile(values, 95) == 95 and percentile(values, 100) == 100
    assert percentile([], 50) is None


def test_rate_serialization() -> None:
    assert Rate(9, 10).as_dict() == {"k": 9, "n": 10, "rate": 0.9, "wilson95": [0.5958, 0.9821]}
