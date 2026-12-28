"""Motion gating: skip model inference on frames where nothing has changed (saves CPU).

Each frame is compared with the last frame that *was* processed, not with its predecessor, so slow movement
accumulates until it crosses the threshold instead of hiding below it frame after frame. At least one frame is
processed every `max_idle_s` even in a still scene (lighting drift, a vehicle stopped at the barrier).
When a frame is skipped, the tracker is not updated either: an unchanged scene cannot end a track.
"""

from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

from controlpark_anpr.ingest.frame import Image


@dataclass(frozen=True, slots=True)
class MotionPolicy:
    enabled: bool = False
    downscale_width: int = 160  # comparison resolution; small = cheap and ignores sensor noise
    pixel_threshold: int = 25  # grey-level change (0-255) that counts as a changed pixel
    min_changed_fraction: float = 0.002  # share of changed pixels that counts as motion (≈ 50 px at 160x90)
    max_idle_s: float = 2.0

    def __post_init__(self) -> None:
        if self.downscale_width < 16 or not 0 < self.pixel_threshold < 256 or not 0 < self.min_changed_fraction < 1 or self.max_idle_s <= 0:
            raise ValueError(f"invalid motion policy: {self}")


class MotionGate:
    def __init__(self, policy: MotionPolicy) -> None:
        self.policy = policy
        self._reference: np.ndarray | None = None
        self._reference_ts: float | None = None
        self._source_shape: tuple[int, ...] | None = None
        self.last_changed_fraction = 0.0

    def _small(self, image: Image) -> np.ndarray:
        height, width = image.shape[:2]
        size = (self.policy.downscale_width, max(1, round(height * self.policy.downscale_width / width)))
        grey = cv2.cvtColor(cv2.resize(image, size, interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        return cv2.GaussianBlur(grey, (5, 5), 0)

    def should_process(self, image: Image, timestamp_s: float) -> bool:
        if not self.policy.enabled:
            return True
        small = self._small(image)
        reference, reference_ts = self._reference, self._reference_ts
        if reference is None or reference_ts is None or image.shape != self._source_shape or timestamp_s < reference_ts:
            decision = True  # first frame, resolution change or timeline restart (reconnect)
            self.last_changed_fraction = 1.0
        else:
            self.last_changed_fraction = float(np.count_nonzero(cv2.absdiff(small, reference) > self.policy.pixel_threshold)) / small.size
            decision = self.last_changed_fraction >= self.policy.min_changed_fraction or timestamp_s - reference_ts >= self.policy.max_idle_s
        if decision:
            self._reference, self._reference_ts, self._source_shape = small, timestamp_s, image.shape
        return decision
