"""The frame representation handed from the input pipeline to later ANPR stages."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import numpy.typing as npt

# Every source adapter delivers images in this one layout, so downstream stages never branch on the
# source: height x width x 3, uint8, BGR channel order.
Image = npt.NDArray[np.uint8]


@dataclass(frozen=True, eq=False, slots=True)
class Frame:
    """One acquired frame.

    `sequence` is assigned by the pipeline to every successfully acquired frame (1, 2, 3, ...) and never
    repeats or goes backwards, even across reconnects; frames dropped by sampling leave gaps.
    `timestamp_s` is the position on the source's own timeline (a file's presentation time, a live
    stream's capture clock); it may restart after a reconnect, so use `sequence` for ordering.
    `captured_at_ms` is wall-clock epoch milliseconds at acquisition, for events that need real time.
    """

    source_id: str
    sequence: int
    timestamp_s: float
    captured_at_ms: int
    image: Image
