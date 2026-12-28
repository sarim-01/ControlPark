"""T1.1 — input pipeline: sequence integrity, sampling, lifecycle, failure recovery, consumer isolation.

`ScriptedSource` is a test double that plays back frames and injected failures; sleeps and the wall clock
are injected, so no test waits or depends on timing.
"""

from __future__ import annotations

import random
from collections.abc import Iterable
from dataclasses import fields
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import MakeVideo, frame_index_from_image

from controlpark_anpr.ingest import (
    Frame,
    InputConfig,
    InputPipeline,
    InputState,
    RawFrame,
    RetryPolicy,
    SourceEndedError,
    SourceReadError,
    SourceUnavailableError,
    StateChange,
)

FPS = 30.0


class ScriptedSource:
    """Plays back `reads` (RawFrame or exception to raise) and `opens` (None or exception) in order."""

    def __init__(self, reads: Iterable[RawFrame | BaseException], *, reconnectable: bool = False, opens: Iterable[BaseException | None] = ()) -> None:
        self.reconnectable = reconnectable
        self._reads = list(reads)
        self._opens = list(opens)
        self.open_calls = 0
        self.close_calls = 0

    def open(self) -> None:
        self.open_calls += 1
        outcome = self._opens.pop(0) if self._opens else None
        if outcome is not None:
            raise outcome

    def read(self) -> RawFrame:
        if not self._reads:
            raise SourceEndedError("script exhausted")
        item = self._reads.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item

    def close(self) -> None:
        self.close_calls += 1


def raw(index: int, fps: float = FPS) -> RawFrame:
    return RawFrame(image=np.full((16, 16, 3), index % 256, dtype=np.uint8), timestamp_s=index / fps)


def config(**overrides: Any) -> InputConfig:
    values: dict[str, Any] = {"source_id": "entry-1", "source_type": "file", "uri": "scripted"}
    values.update(overrides)
    return InputConfig(**values)


class Recorder:
    def __init__(self) -> None:
        self.changes: list[StateChange] = []
        self.sleeps: list[float] = []

    def on_change(self, change: StateChange) -> None:
        self.changes.append(change)

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)

    @property
    def states(self) -> list[InputState]:
        return [c.current for c in self.changes]


def pipeline(source: ScriptedSource, rec: Recorder, **cfg: Any) -> InputPipeline:
    return InputPipeline(config(**cfg), source, on_state_change=rec.on_change, sleep=rec.sleep, wall_clock_ms=lambda: 1_726_740_000_000)


def take_then_stop(pipe: InputPipeline, n: int) -> list[Frame]:
    """Live sources never end on their own: consume n frames, then request a stop like a worker would."""
    received: list[Frame] = []
    for frame in pipe.frames():
        received.append(frame)
        if len(received) == n:
            pipe.stop()
    return received


# -- A. sequence integrity (AC5) -------------------------------------------------------------------


def test_sequences_are_consecutive_without_sampling(make_video: MakeVideo) -> None:
    frames = list(InputPipeline.from_config(config(uri=str(make_video(frames=30)))).frames())
    assert [f.sequence for f in frames] == list(range(1, 31))
    assert [frame_index_from_image(f.image) for f in frames] == list(range(30))


@pytest.mark.parametrize("seed", range(20))
def test_sequences_strictly_increasing_and_unique_under_random_failures(seed: int) -> None:
    rng = random.Random(seed)
    n_frames = rng.randint(20, 60)
    script: list[RawFrame | BaseException] = []
    for i in range(n_frames):
        while rng.random() < 0.25:
            script.append(SourceReadError("glitch"))
            if len(script) >= 2 and all(isinstance(x, SourceReadError) for x in script[-2:]):
                break  # at most 2 consecutive failures (< max_read_retries)
        script.append(raw(i))
    rec = Recorder()
    pipe = pipeline(ScriptedSource(script), rec, sample_fps=rng.choice([None, 5.0, 10.0, 15.0]))
    emitted = [f.sequence for f in pipe.frames()]
    assert all(b > a for a, b in pairwise(emitted)), "strictly increasing"
    assert len(emitted) == len(set(emitted)), "no duplicates"
    assert pipe.health().frames_acquired == n_frames
    assert pipe.state is InputState.STOPPED


# -- B. sampling through the pipeline (AC4) --------------------------------------------------------


def test_30fps_file_sampled_to_10fps(make_video: MakeVideo) -> None:
    pipe = InputPipeline.from_config(config(uri=str(make_video(frames=30, fps=30.0)), sample_fps=10))
    frames = list(pipe.frames())
    assert [frame_index_from_image(f.image) for f in frames] == [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]
    assert [f.sequence for f in frames] == [1, 4, 7, 10, 13, 16, 19, 22, 25, 28]
    assert (pipe.health().frames_acquired, pipe.health().frames_emitted) == (30, 10)


# -- C. lifecycle (AC7) -----------------------------------------------------------------------------


def test_lifecycle_created_starting_running_stopped_at_end_of_file() -> None:
    rec = Recorder()
    pipe = pipeline(ScriptedSource([raw(0), raw(1)]), rec)
    assert pipe.state is InputState.CREATED
    assert len(list(pipe.frames())) == 2
    assert rec.states == [InputState.STARTING, InputState.RUNNING, InputState.STOPPED]
    assert pipe.state is InputState.STOPPED


def test_consumer_closing_the_iterator_stops_and_closes_source() -> None:
    source = ScriptedSource([raw(i) for i in range(10)])
    rec = Recorder()
    pipe = pipeline(source, rec)
    stream = pipe.frames()
    next(stream)
    stream.close()
    assert pipe.state is InputState.STOPPED
    assert rec.changes[-1].reason == "consumer closed"
    assert source.close_calls >= 1


def test_stop_request_ends_iteration_cleanly() -> None:
    rec = Recorder()
    pipe = pipeline(ScriptedSource([raw(i) for i in range(10)]), rec)
    received = []
    for frame in pipe.frames():
        received.append(frame)
        if len(received) == 3:
            pipe.stop()
    assert len(received) == 3
    assert pipe.state is InputState.STOPPED
    assert rec.changes[-1].reason == "stop requested"


def test_frames_can_only_be_consumed_once() -> None:
    pipe = pipeline(ScriptedSource([raw(0)]), Recorder())
    list(pipe.frames())
    with pytest.raises(RuntimeError, match="once"):
        pipe.frames()


# -- D. temporary failures and recovery (AC6) ---------------------------------------------------------


def test_temporary_read_failure_degrades_then_recovers() -> None:
    rec = Recorder()
    source = ScriptedSource([raw(0), SourceReadError("decode glitch"), SourceReadError("decode glitch"), raw(1), raw(2)])
    pipe = pipeline(source, rec, retry=RetryPolicy(max_read_retries=3, read_retry_delay_s=0.1))
    frames = list(pipe.frames())  # must not raise
    assert [f.sequence for f in frames] == [1, 2, 3]
    assert rec.states == [InputState.STARTING, InputState.RUNNING, InputState.DEGRADED, InputState.RUNNING, InputState.STOPPED]
    assert rec.changes[3].reason == "recovered"
    assert rec.sleeps == [0.1, 0.1]
    assert pipe.health().consecutive_read_failures == 0


def test_file_gives_up_after_bounded_retries_without_raising() -> None:
    rec = Recorder()
    source = ScriptedSource([raw(0), *[SourceReadError("corrupt")] * 5, raw(1)])
    pipe = pipeline(source, rec, retry=RetryPolicy(max_read_retries=2, read_retry_delay_s=0.05))
    frames = list(pipe.frames())
    assert [f.sequence for f in frames] == [1]
    assert pipe.state is InputState.ERROR
    assert rec.sleeps == [0.05, 0.05]  # bounded: exactly max_read_retries waits, no tight loop
    health = pipe.health()
    assert health.last_error is not None and "gave up after 3 consecutive failures" in health.last_error


def test_reconnectable_source_reconnects_with_backoff_and_keeps_sequence() -> None:
    rec = Recorder()
    source = ScriptedSource(
        [raw(0), raw(1), SourceReadError("stream dropped"), SourceReadError("stream dropped"), raw(0), raw(1)],
        reconnectable=True,
        opens=[None, SourceUnavailableError("camera offline"), None],
    )
    policy = RetryPolicy(max_read_retries=1, read_retry_delay_s=0.1, max_reconnect_attempts=3, initial_backoff_s=0.5, max_backoff_s=4.0)
    pipe = pipeline(source, rec, retry=policy)
    frames = take_then_stop(pipe, 4)
    assert [f.sequence for f in frames] == [1, 2, 3, 4]  # timeline restarted at 0.0, sequence did not
    assert [f.timestamp_s for f in frames] == pytest.approx([0.0, 1 / FPS, 0.0, 1 / FPS])
    assert rec.states == [
        InputState.STARTING, InputState.RUNNING, InputState.DEGRADED,
        InputState.RECONNECTING, InputState.RUNNING, InputState.STOPPED,
    ]
    assert rec.sleeps == [0.1, 0.5, 1.0]  # one read retry, then backoff 0.5 -> 1.0
    assert source.open_calls == 3
    assert pipe.health().reconnect_attempts == 2


def test_reconnect_exhaustion_ends_in_error_with_capped_backoff() -> None:
    rec = Recorder()
    source = ScriptedSource([SourceReadError("down")], reconnectable=True, opens=[None, *[SourceUnavailableError("offline")] * 10])
    policy = RetryPolicy(max_read_retries=0, max_reconnect_attempts=4, initial_backoff_s=1.0, max_backoff_s=2.0)
    pipe = pipeline(source, rec, retry=policy)
    assert list(pipe.frames()) == []
    assert pipe.state is InputState.ERROR
    assert rec.sleeps == [1.0, 2.0, 2.0, 2.0]
    assert pipe.health().reconnect_attempts == 4
    assert "gave up after 4 reconnect attempts" in (pipe.health().last_error or "")


def test_flapping_source_that_reopens_but_never_delivers_ends_in_error() -> None:
    """Regression: a successful reopen must not reset the budget, or a dead stream cycles forever."""
    rec = Recorder()
    source = ScriptedSource([SourceReadError("no data")] * 100, reconnectable=True)
    policy = RetryPolicy(max_read_retries=1, read_retry_delay_s=0.1, max_reconnect_attempts=3, initial_backoff_s=0.5, max_backoff_s=8.0)
    pipe = pipeline(source, rec, retry=policy)
    assert list(pipe.frames()) == []
    assert pipe.state is InputState.ERROR
    assert rec.sleeps == [0.1, 0.5, 0.1, 1.0, 0.1, 2.0, 0.1]  # backoff keeps growing across reopens
    assert pipe.health().reconnect_attempts == 3
    assert "without a frame" in (pipe.health().last_error or "")


def test_budget_resets_after_a_frame_is_delivered() -> None:
    rec = Recorder()
    drop = [SourceReadError("drop")]
    source = ScriptedSource([raw(0), *drop, raw(1), *drop, raw(2)], reconnectable=True)
    pipe = pipeline(source, rec, retry=RetryPolicy(max_read_retries=0, max_reconnect_attempts=1, initial_backoff_s=0.5))
    assert [f.sequence for f in take_then_stop(pipe, 3)] == [1, 2, 3]
    assert rec.sleeps == [0.5, 0.5]  # each outage starts again from the initial backoff
    assert pipe.state is InputState.STOPPED


def test_reconnectable_source_retries_initial_open() -> None:
    rec = Recorder()
    source = ScriptedSource([raw(0)], reconnectable=True, opens=[SourceUnavailableError("booting"), None])
    pipe = pipeline(source, rec, retry=RetryPolicy(initial_backoff_s=0.5))
    assert [f.sequence for f in take_then_stop(pipe, 1)] == [1]
    assert rec.states == [InputState.STARTING, InputState.RECONNECTING, InputState.RUNNING, InputState.STOPPED]


def test_end_of_live_stream_is_treated_as_failure_and_reconnected() -> None:
    rec = Recorder()
    source = ScriptedSource([raw(0), SourceEndedError("eof"), raw(0)], reconnectable=True)
    pipe = pipeline(source, rec, retry=RetryPolicy(max_read_retries=0, initial_backoff_s=0.2))
    frames = take_then_stop(pipe, 2)
    assert [f.sequence for f in frames] == [1, 2]
    assert rec.states == [InputState.STARTING, InputState.RUNNING, InputState.RECONNECTING, InputState.RUNNING, InputState.STOPPED]


def test_stop_during_backoff_ends_without_further_attempts() -> None:
    rec = Recorder()
    source = ScriptedSource([SourceReadError("down")], reconnectable=True, opens=[None, *[SourceUnavailableError("offline")] * 10])
    pipe = pipeline(source, rec, retry=RetryPolicy(max_read_retries=0, max_reconnect_attempts=10))

    def sleep_then_stop(seconds: float) -> None:
        rec.sleeps.append(seconds)
        pipe.stop()

    pipe._sleep = sleep_then_stop  # stop arrives while waiting for the first backoff
    assert list(pipe.frames()) == []
    assert pipe.state is InputState.STOPPED
    assert source.open_calls == 1  # no reconnect attempt after stop


def test_unavailable_non_reconnectable_source_is_error() -> None:
    pipe = pipeline(ScriptedSource([], opens=[SourceUnavailableError("locked")]), Recorder())
    assert list(pipe.frames()) == []
    assert pipe.state is InputState.ERROR


def test_unexpected_exception_marks_error_and_propagates() -> None:
    pipe = pipeline(ScriptedSource([raw(0), ZeroDivisionError("bug")]), Recorder())
    with pytest.raises(ZeroDivisionError):
        list(pipe.frames())
    assert pipe.state is InputState.ERROR


# -- E. invalid configuration at runtime -----------------------------------------------------------------


def test_missing_file_ends_in_error_state_not_exception(tmp_path: Path) -> None:
    rec = Recorder()
    pipe = InputPipeline.from_config(config(uri=str(tmp_path / "missing.avi")), on_state_change=rec.on_change)
    assert list(pipe.frames()) == []
    assert rec.states == [InputState.STARTING, InputState.ERROR]
    assert "not found" in (pipe.health().last_error or "")


# -- F. consumer isolation (AC3/AC10) -----------------------------------------------------------------------


def downstream_stage(frames: Iterable[Frame]) -> list[tuple[str, int, tuple[int, ...]]]:
    """Stands in for a future VideoDetector: it sees only Frame, never the source."""
    return [(f.source_id, f.sequence, f.image.shape) for f in frames]


def test_consumer_receives_identical_frame_type_from_any_source(make_video: MakeVideo) -> None:
    from_file = InputPipeline.from_config(config(uri=str(make_video(frames=3, size=(16, 16)))))
    from_fake = pipeline(ScriptedSource([raw(0), raw(1), raw(2)]), Recorder())
    assert downstream_stage(from_file.frames()) == downstream_stage(from_fake.frames()) == [
        ("entry-1", 1, (16, 16, 3)),
        ("entry-1", 2, (16, 16, 3)),
        ("entry-1", 3, (16, 16, 3)),
    ]


def test_frame_carries_only_the_agreed_fields() -> None:
    assert [f.name for f in fields(Frame)] == ["source_id", "sequence", "timestamp_s", "captured_at_ms", "image"]
    frame = next(pipeline(ScriptedSource([raw(0)]), Recorder()).frames())
    assert frame.captured_at_ms == 1_726_740_000_000
    assert frame.image.dtype == np.uint8 and frame.image.ndim == 3


def test_health_snapshot_reports_counts() -> None:
    pipe = pipeline(ScriptedSource([raw(i) for i in range(9)]), Recorder(), sample_fps=10.0)
    list(pipe.frames())
    health = pipe.health()
    assert (health.source_id, health.state, health.frames_acquired, health.frames_emitted) == ("entry-1", InputState.STOPPED, 9, 3)
    assert health.last_frame_at_ms == 1_726_740_000_000
