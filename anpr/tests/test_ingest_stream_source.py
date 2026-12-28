"""Live stream adapter against a local in-process MJPEG server (no camera, no network beyond loopback).

Integration tests: real sockets and wall-clock time. Assertions check order and content, never exact
timing, so they are robust on slow machines.
"""

from __future__ import annotations

import itertools
import time

import pytest
from mjpeg_server import MjpegServer, level_to_index, unwrap

from controlpark_anpr.ingest import (
    InputConfig,
    InputPipeline,
    InputState,
    RetryPolicy,
    SourceReadError,
    SourceUnavailableError,
    StateChange,
    StreamSource,
    redact_url,
)

pytestmark = pytest.mark.integration


def test_reads_every_frame_in_order_when_not_latest_only() -> None:
    with MjpegServer(frames_per_connection=12) as server:
        source = StreamSource(server.url, latest_only=False, open_timeout_s=5, read_timeout_s=3)
        source.open()
        indices = [level_to_index(source.read().image) for _ in range(12)]
        with pytest.raises(SourceReadError):
            source.read()
        source.close()
    assert indices == list(range(12))


def test_latest_only_drops_backlog_for_slow_consumer() -> None:
    with MjpegServer(frames_per_connection=None, fps=60) as server:
        source = StreamSource(server.url, open_timeout_s=5, read_timeout_s=3)
        source.open()
        indices = []
        for _ in range(6):
            indices.append(level_to_index(source.read().image))
            time.sleep(0.2)  # consumer ~5 fps vs camera 60 fps (~12 frames per read, below the 32-frame wrap)
        source.close()
    frame_numbers = unwrap(indices)
    assert all(b > a for a, b in itertools.pairwise(frame_numbers)), frame_numbers
    assert frame_numbers[-1] - frame_numbers[0] > len(frame_numbers), f"expected skipped frames, got {frame_numbers}"


def test_live_timestamps_come_from_monotonic_clock() -> None:
    with MjpegServer(frames_per_connection=None) as server:
        source = StreamSource(server.url, open_timeout_s=5, read_timeout_s=3)
        source.open()
        before = time.monotonic()
        stamps = [source.read().timestamp_s for _ in range(3)]
        source.close()
    assert stamps == sorted(stamps)
    assert stamps[-1] >= before - 1.0


def test_unreachable_stream_is_unavailable_not_a_crash() -> None:
    source = StreamSource("http://127.0.0.1:9/nothing.mjpg", open_timeout_s=1, read_timeout_s=1)
    with pytest.raises(SourceUnavailableError, match="cannot open stream"):
        source.open()


def test_credentials_never_appear_in_errors() -> None:
    url = "rtsp://admin:s3cret@127.0.0.1:9/cam"
    assert redact_url(url) == "rtsp://***@127.0.0.1:9/cam"
    assert redact_url("http://127.0.0.1/stream") == "http://127.0.0.1/stream"
    source = StreamSource(url, open_timeout_s=1, read_timeout_s=1)
    with pytest.raises(SourceUnavailableError) as excinfo:
        source.open()
    assert "s3cret" not in str(excinfo.value)


def test_pipeline_reconnects_after_stream_drop_and_keeps_sequence() -> None:
    changes: list[StateChange] = []
    with MjpegServer(frames_per_connection=6, fps=30) as server:
        config = InputConfig(
            source_id="gate-http",
            source_type="http",
            uri=server.url,
            retry=RetryPolicy(max_read_retries=0, max_reconnect_attempts=5, initial_backoff_s=0.05, max_backoff_s=0.2),
            open_timeout_s=5,
            read_timeout_s=2,
        )
        pipe = InputPipeline.from_config(config, on_state_change=changes.append)
        frames = []
        for frame in pipe.frames():
            frames.append(frame)
            if len(frames) == 9:
                pipe.stop()
        assert server.connections >= 2
    assert [f.sequence for f in frames] == list(range(1, 10))
    indices = [level_to_index(f.image) for f in frames]
    assert indices == sorted(indices) and len(set(indices)) == len(indices), indices
    states = [c.current for c in changes]
    assert InputState.RECONNECTING in states and states[-1] is InputState.STOPPED
    assert pipe.health().reconnect_attempts >= 1


def test_stream_source_types_are_selected_from_config() -> None:
    for kind, uri in (("http", "http://127.0.0.1/stream.mjpg"), ("rtsp", "rtsp://127.0.0.1:8554/gate")):
        pipe = InputPipeline.from_config(InputConfig(source_id="cam", source_type=kind, uri=uri))
        assert isinstance(pipe._source, StreamSource)
