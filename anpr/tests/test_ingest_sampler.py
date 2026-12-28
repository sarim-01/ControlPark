"""T1.1 — deterministic frame sampling (synthetic timestamps; no clocks, no sleeps)."""

from __future__ import annotations

import pytest

from controlpark_anpr.ingest.sampler import FrameSampler


def forwarded(target_fps: float | None, timestamps: list[float]) -> list[int]:
    sampler = FrameSampler(target_fps)
    return [i for i, t in enumerate(timestamps) if sampler.accept(t)]


def at_fps(fps: float, count: int, start: float = 0.0) -> list[float]:
    return [start + k / fps for k in range(count)]


def test_30fps_sampled_to_10fps_forwards_every_third_frame() -> None:
    assert forwarded(10, at_fps(30, 30)) == [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]


def test_non_integer_ratio_is_exact() -> None:
    # 12 fps from 30 fps: first frame at or after each n/12 s -> k = ceil(2.5 n).
    assert forwarded(12, at_fps(30, 30)) == [0, 3, 5, 8, 10, 13, 15, 18, 20, 23, 25, 28]


@pytest.mark.parametrize(("source_fps", "target_fps", "seconds"), [(30, 10, 10), (25, 5, 8), (30, 7.5, 4), (15, 1, 20)])
def test_forwarded_count_matches_target_rate(source_fps: float, target_fps: float, seconds: int) -> None:
    count = int(source_fps * seconds)
    assert len(forwarded(target_fps, at_fps(source_fps, count))) == int(target_fps * seconds)


def test_none_forwards_every_frame() -> None:
    assert forwarded(None, at_fps(30, 17)) == list(range(17))


def test_target_above_source_rate_forwards_every_frame() -> None:
    assert forwarded(60, at_fps(30, 30)) == list(range(30))


def test_gap_reanchors_instead_of_bursting() -> None:
    timestamps = [0.0, 0.1, 0.2, 5.0, 5.033, 5.066, 5.1, 5.2]
    # After the jump to 5.0 the next frame is due at 5.1, not at 0.3, 0.4, ... (no burst).
    assert forwarded(10, timestamps) == [0, 1, 2, 3, 6, 7]


def test_restarted_timeline_starts_fresh_schedule() -> None:
    timestamps = [*at_fps(30, 10), *at_fps(30, 10)]  # second run restarts at 0.0 (e.g. after reconnect)
    assert forwarded(10, timestamps) == [0, 3, 6, 9, 10, 13, 16, 19]


def test_reset_forgets_schedule() -> None:
    sampler = FrameSampler(10)
    assert sampler.accept(0.0) is True
    assert sampler.accept(0.05) is False
    sampler.reset()
    assert sampler.accept(0.05) is True


@pytest.mark.parametrize("bad", [0, -1, float("nan"), float("inf")])
def test_invalid_target_rejected(bad: float) -> None:
    with pytest.raises(ValueError):
        FrameSampler(bad)
