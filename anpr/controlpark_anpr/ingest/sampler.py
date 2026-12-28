"""Frame-rate sampling on the source's own timeline (deterministic for files, capture clock for live)."""

from __future__ import annotations

import math

# Absorbs floating-point error when a frame time lands exactly on a sampling boundary (e.g. 3/30 vs 1/10).
_EPSILON_S = 1e-6


class FrameSampler:
    """Forwards at most `target_fps` frames per second of source time; `None` forwards every frame.

    The schedule advances by exactly one interval per forwarded frame, so a 30 fps source sampled at
    10 fps forwards frames 0, 3, 6, ... After a gap (dropped or slow frames) the schedule re-anchors to
    the next forwarded frame instead of bursting to catch up; a timeline that goes backwards (source
    restarted after a reconnect) starts a fresh schedule.
    """

    def __init__(self, target_fps: float | None) -> None:
        if target_fps is not None and not (math.isfinite(target_fps) and target_fps > 0):
            raise ValueError("target_fps must be a finite number > 0, or None")
        self._interval = None if target_fps is None else 1.0 / target_fps
        self._next_due: float | None = None
        self._last_timestamp: float | None = None

    def reset(self) -> None:
        self._next_due = None
        self._last_timestamp = None

    def accept(self, timestamp_s: float) -> bool:
        restarted = self._last_timestamp is not None and timestamp_s < self._last_timestamp
        self._last_timestamp = timestamp_s
        if self._interval is None:
            return True
        if self._next_due is None or restarted:
            self._next_due = timestamp_s + self._interval
            return True
        if timestamp_s + _EPSILON_S < self._next_due:
            return False
        self._next_due += self._interval
        if self._next_due <= timestamp_s + _EPSILON_S:
            self._next_due = timestamp_s + self._interval
        return True
