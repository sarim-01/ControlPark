"""Evaluation metrics: IoU matching, rates with Wilson 95% intervals,
and the §8.2 gate outcome rule (PASS / FAIL / INCONCLUSIVE judged on the interval, never the point estimate).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from statistics import NormalDist
from typing import Literal

from controlpark_anpr.stages import Box

Z95 = NormalDist().inv_cdf(0.975)


@dataclass(frozen=True, slots=True)
class Rate:
    successes: int
    total: int

    @property
    def value(self) -> float | None:
        return self.successes / self.total if self.total else None

    @property
    def wilson(self) -> tuple[float, float] | None:
        return wilson_interval(self.successes, self.total)

    def as_dict(self) -> dict[str, object]:
        interval = self.wilson
        return {"k": self.successes, "n": self.total, "rate": None if self.value is None else round(self.value, 4),
                "wilson95": None if interval is None else [round(interval[0], 4), round(interval[1], 4)]}


def wilson_interval(k: int, n: int, z: float = Z95) -> tuple[float, float] | None:
    """Wilson score interval. None when n == 0."""
    if n == 0:
        return None
    if not 0 <= k <= n:
        raise ValueError("need 0 <= k <= n")
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return max(0.0, centre - half), min(1.0, centre + half)


Outcome = Literal["PASS", "FAIL", "INCONCLUSIVE", "NO DATA"]


def gate_outcome(rate: Rate, threshold: float) -> Outcome:
    """§8.2: PASS if lower bound ≥ T, FAIL if upper bound < T, otherwise INCONCLUSIVE."""
    interval = rate.wilson
    if interval is None:
        return "NO DATA"
    low, high = interval
    if low >= threshold:
        return "PASS"
    if high < threshold:
        return "FAIL"
    return "INCONCLUSIVE"


def greedy_match(truth: Sequence[Box], predicted: Sequence[Box], iou_threshold: float = 0.5) -> list[tuple[int, int]]:
    """One-to-one matching, highest IoU first. Returns (truth_index, predicted_index) pairs."""
    pairs = sorted(((t.iou(p), ti, pi) for ti, t in enumerate(truth) for pi, p in enumerate(predicted)), reverse=True)
    used_t: set[int] = set()
    used_p: set[int] = set()
    matches = []
    for iou, ti, pi in pairs:
        if iou < iou_threshold:
            break
        if ti in used_t or pi in used_p:
            continue
        used_t.add(ti)
        used_p.add(pi)
        matches.append((ti, pi))
    return matches


def percentile(values: Sequence[float], q: float) -> float | None:
    """Nearest-rank percentile (q in 0..100)."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(q / 100 * len(ordered)))
    return ordered[rank - 1]
