"""Shared test fixtures. Synthetic videos are generated on the fly — no dataset, camera or download."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import cv2
import numpy as np
import pytest

MakeVideo = Callable[..., Path]

# Frame i of a synthetic video is a solid image of brightness i * LEVEL_STEP, so its index can be
# recovered from the decoded pixels (verified exact with MJPG in this environment).
LEVEL_STEP = 8


def frame_index_from_image(image: np.ndarray) -> int:
    return round(float(image.mean()) / LEVEL_STEP)


@pytest.fixture
def make_video(tmp_path: Path) -> MakeVideo:
    def _make(frames: int = 30, fps: float = 30.0, size: tuple[int, int] = (64, 48), name: str = "clip.avi") -> Path:
        assert frames * LEVEL_STEP <= 255, "brightness encoding supports at most 32 frames"
        # OpenCV's MJPG writer crashed the process (heap corruption) on a 4x4 frame in this environment;
        # keep test videos to whole 16-pixel macroblocks.
        assert size[0] % 16 == 0 and size[1] % 16 == 0, "test video size must be a multiple of 16"
        path = tmp_path / name
        writer = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"MJPG"), fps, size)
        assert writer.isOpened(), "OpenCV could not create a test video"
        width, height = size
        for i in range(frames):
            writer.write(np.full((height, width, 3), i * LEVEL_STEP, dtype=np.uint8))
        writer.release()
        return path

    return _make
