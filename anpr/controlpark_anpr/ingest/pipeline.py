"""The input pipeline: acquire → number → sample → emit, with lifecycle state and bounded recovery.

Output style: a synchronous iterator (`for frame in pipeline.frames(): ...`). ANPR runs one worker process
per camera and OpenCV reads block, so a plain iterator is the simplest correct
shape: the consumer's pace is natural backpressure, and tests need no event loop or threads. Frames are
emitted only in RUNNING; lifecycle and failures are observed through `state`, `health()` and the optional
`on_state_change` callback, never through exceptions escaping the frame loop.

Failure handling (all limits come from `RetryPolicy`, all finite):
- `SourceReadError`: DEGRADED, retry the read up to `max_read_retries` times; after that a reconnectable
  source is reopened (RECONNECTING, exponential backoff, at most `max_reconnect_attempts` since the last
  successfully read frame), a file ends in ERROR.
- `SourceEndedError`: a file ends in STOPPED; for a reconnectable source it is treated as a failure.
- `SourceUnavailableError` on open: reconnectable sources retry with backoff, others end in ERROR.
- `InputConfigError`: ERROR immediately (retrying cannot help).
- Any other exception is a bug: state becomes ERROR and the exception propagates (the worker's
  supervisor restarts the process) rather than being silently swallowed.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from enum import StrEnum
from typing import Any

from controlpark_anpr.ingest.config import InputConfig, InputConfigError
from controlpark_anpr.ingest.frame import Frame
from controlpark_anpr.ingest.sampler import FrameSampler
from controlpark_anpr.ingest.sources import (
    FrameSource,
    SourceEndedError,
    SourceReadError,
    SourceUnavailableError,
    create_source,
)


class InputState(StrEnum):
    CREATED = "created"
    STARTING = "starting"
    RUNNING = "running"
    DEGRADED = "degraded"  # reads failing on an open source; retrying
    RECONNECTING = "reconnecting"  # reopening a reconnectable source
    STOPPED = "stopped"  # finished normally (end of file, stop() requested, consumer closed the iterator)
    ERROR = "error"  # gave up: bad configuration or recovery exhausted


TERMINAL_STATES = frozenset({InputState.STOPPED, InputState.ERROR})


@dataclass(frozen=True, slots=True)
class StateChange:
    previous: InputState
    current: InputState
    reason: str | None


@dataclass(frozen=True, slots=True)
class InputHealth:
    """Snapshot for a future site health indicator (booth status bar / DeviceHealth events)."""

    source_id: str
    state: InputState
    frames_acquired: int
    frames_emitted: int
    consecutive_read_failures: int
    reconnect_attempts: int
    last_error: str | None
    last_frame_at_ms: int | None


def _wall_clock_ms() -> int:
    return time.time_ns() // 1_000_000


class InputPipeline:
    def __init__(
        self,
        config: InputConfig,
        source: FrameSource,
        *,
        on_state_change: Callable[[StateChange], None] | None = None,
        sleep: Callable[[float], None] | None = None,
        wall_clock_ms: Callable[[], int] = _wall_clock_ms,
    ) -> None:
        self._config = config
        self._source = source
        self._sampler = FrameSampler(config.sample_fps)
        self._on_state_change = on_state_change
        self._stop_requested = threading.Event()
        # Default sleep wakes up early when stop() is called, so backoff never delays shutdown.
        self._sleep = sleep if sleep is not None else self._stop_requested.wait
        self._wall_clock_ms = wall_clock_ms
        self._state = InputState.CREATED
        self._consumed = False
        self._sequence = 0
        self._emitted = 0
        self._consecutive_failures = 0
        self._reconnect_attempts = 0
        self._attempts_since_frame = 0
        self._last_error: str | None = None
        self._last_frame_at_ms: int | None = None

    @classmethod
    def from_config(cls, config: InputConfig, **kwargs: Any) -> InputPipeline:
        """Builds the pipeline with the adapter selected by `config.source_type`."""
        return cls(config, create_source(config), **kwargs)

    @property
    def state(self) -> InputState:
        return self._state

    def health(self) -> InputHealth:
        return InputHealth(
            source_id=self._config.source_id,
            state=self._state,
            frames_acquired=self._sequence,
            frames_emitted=self._emitted,
            consecutive_read_failures=self._consecutive_failures,
            reconnect_attempts=self._reconnect_attempts,
            last_error=self._last_error,
            last_frame_at_ms=self._last_frame_at_ms,
        )

    def stop(self) -> None:
        """Requests a clean stop; safe to call from another thread. The iterator ends in STOPPED."""
        self._stop_requested.set()

    def frames(self) -> Iterator[Frame]:
        """Yields sampled frames until the source ends, stop() is called, or recovery is exhausted."""
        if self._consumed:
            raise RuntimeError("frames() can only be consumed once per pipeline")
        self._consumed = True
        return self._run()

    # -- internals ---------------------------------------------------------------------------------

    def _set_state(self, state: InputState, reason: str | None = None) -> None:
        if state is self._state:
            return
        previous, self._state = self._state, state
        if self._on_state_change is not None:
            self._on_state_change(StateChange(previous, state, reason))

    def _fail(self, reason: str) -> None:
        self._last_error = reason
        self._set_state(InputState.ERROR, reason)

    def _run(self) -> Iterator[Frame]:
        self._set_state(InputState.STARTING)
        try:
            if not self._open():
                return
            self._set_state(InputState.RUNNING)
            while not self._stop_requested.is_set():
                try:
                    raw = self._source.read()
                except SourceEndedError as ended:
                    if not self._source.reconnectable:
                        self._set_state(InputState.STOPPED, str(ended))
                        return
                    if not self._recover(f"stream ended: {ended}"):
                        return
                    continue
                except SourceReadError as error:
                    if not self._recover(f"read failed: {error}"):
                        return
                    continue
                except InputConfigError as error:
                    self._fail(f"configuration error: {error}")
                    return
                if self._state is not InputState.RUNNING:
                    self._set_state(InputState.RUNNING, "recovered")
                self._consecutive_failures = 0
                self._attempts_since_frame = 0
                self._sequence += 1
                self._last_frame_at_ms = self._wall_clock_ms()
                if not self._sampler.accept(raw.timestamp_s):
                    continue
                self._emitted += 1
                yield Frame(
                    source_id=self._config.source_id,
                    sequence=self._sequence,
                    timestamp_s=raw.timestamp_s,
                    captured_at_ms=self._last_frame_at_ms,
                    image=raw.image,
                )
        except Exception as error:
            # A bug or an unexpected backend failure: record it and let the worker's supervisor see it.
            # (GeneratorExit / KeyboardInterrupt / SystemExit are shutdowns and end in STOPPED below.)
            self._fail(f"unexpected {type(error).__name__}: {error}")
            raise
        finally:
            self._source.close()
            if self._state not in TERMINAL_STATES:
                self._set_state(InputState.STOPPED, "stop requested" if self._stop_requested.is_set() else "consumer closed")

    def _open(self) -> bool:
        """Initial open; reconnectable sources retry with backoff. Returns False once terminal."""
        try:
            self._source.open()
            return True
        except InputConfigError as error:
            self._fail(f"configuration error: {error}")
            return False
        except SourceUnavailableError as error:
            if not self._source.reconnectable:
                self._fail(f"source unavailable: {error}")
                return False
            self._last_error = f"source unavailable: {error}"
            return self._reconnect(self._last_error, already_closed=True)

    def _recover(self, reason: str) -> bool:
        """Handles a failed read. Returns True to keep reading (the loop re-checks stop), False once terminal."""
        self._consecutive_failures += 1
        self._last_error = reason
        if self._consecutive_failures <= self._config.retry.max_read_retries:
            self._set_state(InputState.DEGRADED, reason)
            self._sleep(self._config.retry.read_retry_delay_s)
            return True
        if self._source.reconnectable:
            return self._reconnect(reason, already_closed=False)
        self._fail(f"{reason} (gave up after {self._consecutive_failures} consecutive failures)")
        return False

    def _set_stopped(self) -> bool:
        self._set_state(InputState.STOPPED, "stop requested")
        return False

    def _reconnect(self, reason: str, *, already_closed: bool) -> bool:
        """Reopens a reconnectable source with exponential backoff. The attempt budget and the backoff are
        counted since the last successfully read frame — not since the last successful open — so a source
        that reopens but never delivers ("flapping") still ends in ERROR instead of cycling forever."""
        self._set_state(InputState.RECONNECTING, reason)
        if not already_closed:
            self._source.close()
        policy = self._config.retry
        while self._attempts_since_frame < policy.max_reconnect_attempts:
            if self._stop_requested.is_set():
                return self._set_stopped()
            exponent = min(self._attempts_since_frame, 32)
            self._sleep(min(policy.initial_backoff_s * 2**exponent, policy.max_backoff_s))
            if self._stop_requested.is_set():
                return self._set_stopped()
            self._attempts_since_frame += 1
            self._reconnect_attempts += 1
            try:
                self._source.open()
            except SourceUnavailableError as error:
                self._last_error = f"reconnect failed: {error}"
                continue
            except InputConfigError as error:
                self._fail(f"configuration error: {error}")
                return False
            self._consecutive_failures = 0
            self._sampler.reset()
            self._set_state(InputState.RUNNING, "reconnected")
            return True
        self._fail(f"{reason} (gave up after {self._attempts_since_frame} reconnect attempts without a frame)")
        return False
