"""T1.1 — local video file adapter, on synthetic videos generated per test."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from conftest import MakeVideo, frame_index_from_image

from controlpark_anpr.ingest import InputConfig, InputConfigError
from controlpark_anpr.ingest.sources import SourceEndedError, VideoFileSource, create_source


def test_reads_every_frame_in_order_with_file_timeline(make_video: MakeVideo) -> None:
    source = VideoFileSource(str(make_video(frames=30, fps=30.0)))
    source.open()
    frames = []
    with pytest.raises(SourceEndedError):
        while True:
            frames.append(source.read())
    source.close()

    assert len(frames) == 30
    assert [frame_index_from_image(f.image) for f in frames] == list(range(30))
    assert [f.timestamp_s for f in frames] == pytest.approx([i / 30 for i in range(30)])
    assert all(f.image.dtype == np.uint8 and f.image.shape == (48, 64, 3) for f in frames)


def test_timeline_follows_container_frame_rate(make_video: MakeVideo) -> None:
    source = VideoFileSource(str(make_video(frames=5, fps=10.0)))
    source.open()
    assert [source.read().timestamp_s for _ in range(5)] == pytest.approx([0.0, 0.1, 0.2, 0.3, 0.4])
    source.close()


def test_reopen_restarts_from_the_first_frame(make_video: MakeVideo) -> None:
    source = VideoFileSource(str(make_video(frames=4)))
    source.open()
    source.read()
    source.read()
    source.open()
    assert frame_index_from_image(source.read().image) == 0
    source.close()


def test_missing_file_is_a_config_error(tmp_path: Path) -> None:
    with pytest.raises(InputConfigError, match="not found"):
        VideoFileSource(str(tmp_path / "missing.avi")).open()


def test_non_video_file_is_a_config_error(tmp_path: Path) -> None:
    bogus = tmp_path / "notes.avi"
    bogus.write_text("not a video", encoding="utf-8")
    with pytest.raises(InputConfigError):
        VideoFileSource(str(bogus)).open()


def test_read_before_open_is_a_programming_error(make_video: MakeVideo) -> None:
    with pytest.raises(RuntimeError, match="not open"):
        VideoFileSource(str(make_video(frames=2))).read()


def test_close_is_idempotent(make_video: MakeVideo) -> None:
    source = VideoFileSource(str(make_video(frames=2)))
    source.close()
    source.open()
    source.close()
    source.close()


def test_file_source_is_not_reconnectable() -> None:
    assert VideoFileSource("x.avi").reconnectable is False


def test_factory_builds_file_adapter(make_video: MakeVideo) -> None:
    config = InputConfig(source_id="entry-1", source_type="file", uri=str(make_video(frames=2)))
    assert isinstance(create_source(config), VideoFileSource)
