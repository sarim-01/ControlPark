"""Input source contract and adapters.

A source only acquires raw images; sequence numbers, sampling, retries and health belong to the pipeline.
Adapters report problems with the small error vocabulary below so the pipeline can react uniformly:

- `InputConfigError`       — cannot work with this configuration (missing/undecodable file): give up.
- `SourceUnavailableError` — cannot be opened right now; a reconnectable source may succeed later.
- `SourceReadError`        — one read failed; the source may recover.
- `SourceEndedError`       — no more frames (end of a file).

Adapters: `VideoFileSource` (local files: development, replay, tests) and `StreamSource` (RTSP production IP
cameras and HTTP/MJPEG network cameras, including the phone camera demo — DEMO-1). Both satisfy `FrameSource`.
"""

from __future__ import annotations

import math
import os
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Protocol, cast

import cv2
import numpy as np

from controlpark_anpr.ingest.config import InputConfig, InputConfigError
from controlpark_anpr.ingest.frame import Image


class SourceError(Exception):
    """Base class for runtime source problems (configuration problems use InputConfigError)."""


class SourceUnavailableError(SourceError):
    """The source cannot be opened right now."""


class SourceReadError(SourceError):
    """A single read failed; the source may deliver frames again."""


class SourceEndedError(SourceError):
    """The source has no more frames."""


@dataclass(frozen=True, eq=False, slots=True)
class RawFrame:
    """What an adapter delivers: an image in the `Image` layout and its time on the source's timeline."""

    image: Image
    timestamp_s: float


class FrameSource(Protocol):
    @property
    def reconnectable(self) -> bool:
        """True for live sources worth reopening after a failure (RTSP/HTTP); False for files."""
        ...

    def open(self) -> None: ...

    def read(self) -> RawFrame: ...

    def close(self) -> None: ...


def _checked_image(image: object) -> Image:
    """Enforces the `Image` layout (H x W x 3, uint8) every adapter must deliver."""
    if not isinstance(image, np.ndarray) or image.dtype != np.uint8 or image.ndim != 3 or image.shape[2] != 3:
        shape = getattr(image, "shape", None)
        dtype = getattr(image, "dtype", None)
        raise SourceReadError(f"unexpected frame layout {dtype} {shape}")
    return cast(Image, image)


_USERINFO = re.compile(r"^([a-z][a-z0-9+.-]*://)[^/@]*@", re.IGNORECASE)


def redact_url(url: str) -> str:
    """Removes credentials (`rtsp://user:pass@host` → `rtsp://***@host`) so they never reach logs."""
    return _USERINFO.sub(r"\1***@", url)


class VideoFileSource:
    """Reads a local video file frame by frame. Timestamps are frame index / container frame rate, so
    replaying the same file always yields the same timeline (no dependence on wall-clock speed)."""

    reconnectable = False

    def __init__(self, path: str) -> None:
        self._path = path
        self._capture: cv2.VideoCapture | None = None
        self._fps = 0.0
        self._frame_count = 0
        self._index = 0

    def open(self) -> None:
        self.close()
        if not os.path.isfile(self._path):
            raise InputConfigError(f"video file not found: {self._path}")
        capture = cv2.VideoCapture(self._path)
        if not capture.isOpened():
            capture.release()
            raise InputConfigError(f"video file cannot be decoded: {self._path}")
        fps = capture.get(cv2.CAP_PROP_FPS)
        if not (math.isfinite(fps) and fps > 0):
            capture.release()
            raise InputConfigError(f"video file reports no usable frame rate: {self._path}")
        self._capture = capture
        self._fps = fps
        self._frame_count = max(0, int(capture.get(cv2.CAP_PROP_FRAME_COUNT)))
        self._index = 0

    def read(self) -> RawFrame:
        if self._capture is None:
            raise RuntimeError("read() called on a source that is not open")
        ok, image = self._capture.read()
        if not ok or image is None:
            if self._frame_count == 0 or self._index >= self._frame_count:
                raise SourceEndedError(f"end of video after {self._index} frames")
            raise SourceReadError(f"failed to decode frame {self._index} of {self._frame_count}")
        checked = _checked_image(image)
        timestamp_s = self._index / self._fps
        self._index += 1
        return RawFrame(image=checked, timestamp_s=timestamp_s)

    def close(self) -> None:
        if self._capture is not None:
            self._capture.release()
            self._capture = None


class StreamSource:
    """Live network stream (RTSP or HTTP/MJPEG) through OpenCV's FFmpeg backend.

    With `latest_only=True` (default) a grabber thread reads continuously and keeps only the newest frame,
    so a consumer slower than the camera always gets a fresh frame instead of an ever-growing backlog —
    which is what keeps "vehicle at gate → plate on booth" latency bounded. The grabber thread owns the
    capture after `open()`, so OpenCV objects are never used from two threads at once. Every blocking call
    is bounded: opening by `open_timeout_s`, waiting for a frame by `read_timeout_s`.

    Timestamps come from `clock` (monotonic) at grab time. Stream loss surfaces as `SourceReadError`;
    the pipeline then reconnects (`reconnectable = True`).
    """

    reconnectable = True

    def __init__(
        self,
        url: str,
        *,
        open_timeout_s: float = 5.0,
        read_timeout_s: float = 5.0,
        latest_only: bool = True,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._url = url
        self._open_timeout_s = open_timeout_s
        self._read_timeout_s = read_timeout_s
        self._latest_only = latest_only
        self._clock = clock
        self._capture: cv2.VideoCapture | None = None  # used directly only when latest_only is False
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._cond = threading.Condition()
        self._latest: RawFrame | None = None
        self._latest_seq = 0
        self._delivered_seq = 0
        self._error: str | None = None

    @property
    def display_url(self) -> str:
        return redact_url(self._url)

    def open(self) -> None:
        self.close()
        params = [
            cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, int(self._open_timeout_s * 1000),
            cv2.CAP_PROP_READ_TIMEOUT_MSEC, int(self._read_timeout_s * 1000),
        ]
        capture = cv2.VideoCapture(self._url, cv2.CAP_FFMPEG, params)
        if not capture.isOpened():
            capture.release()
            raise SourceUnavailableError(f"cannot open stream {self.display_url}")
        if not self._latest_only:
            self._capture = capture
            return
        self._stop.clear()
        with self._cond:
            self._latest, self._latest_seq, self._delivered_seq, self._error = None, 0, 0, None
        self._thread = threading.Thread(target=self._grab_loop, args=(capture,), name=f"grab:{self.display_url}", daemon=True)
        self._thread.start()

    def _grab_loop(self, capture: cv2.VideoCapture) -> None:
        try:
            while not self._stop.is_set():
                ok, image = capture.read()
                timestamp_s = self._clock()
                with self._cond:
                    if not ok or image is None:
                        self._error = "stream read failed or ended"
                        self._cond.notify_all()
                        return
                    try:
                        checked = _checked_image(image)
                    except SourceReadError as error:
                        self._error = str(error)
                        self._cond.notify_all()
                        return
                    self._latest = RawFrame(image=checked, timestamp_s=timestamp_s)
                    self._latest_seq += 1
                    self._cond.notify_all()
        finally:
            capture.release()

    def read(self) -> RawFrame:
        if not self._latest_only:
            if self._capture is None:
                raise RuntimeError("read() called on a source that is not open")
            ok, image = self._capture.read()
            if not ok or image is None:
                raise SourceReadError("stream read failed or ended")
            return RawFrame(image=_checked_image(image), timestamp_s=self._clock())
        if self._thread is None:
            raise RuntimeError("read() called on a source that is not open")
        deadline = time.monotonic() + self._read_timeout_s
        with self._cond:
            while self._latest_seq == self._delivered_seq and self._error is None:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise SourceReadError(f"no new frame within {self._read_timeout_s:g}s")
                self._cond.wait(remaining)
            if self._latest_seq != self._delivered_seq and self._latest is not None:
                self._delivered_seq = self._latest_seq  # frames grabbed in between are dropped on purpose
                return self._latest
            raise SourceReadError(self._error or "stream stopped")

    def close(self) -> None:
        self._stop.set()
        if self._thread is not None:
            # The grab loop exits at the next frame or read timeout and releases the capture itself.
            self._thread.join(timeout=self._read_timeout_s + 1.0)
            self._thread = None
        if self._capture is not None:
            self._capture.release()
            self._capture = None


def parse_push_uri(uri: str) -> tuple[str, int]:
    """`push://0.0.0.0:8081` -> ("0.0.0.0", 8081). Host defaults to all interfaces so a phone on the
    LAN can reach it; a laptop bound only to loopback is the commonest reason a phone cannot connect."""
    rest = uri[len("push://"):]
    host, _, port = rest.partition(":")
    if not port.isdigit():
        raise InputConfigError(f"push uri needs a port: push://host:port, got {uri!r}")
    number = int(port)
    if not (1 <= number <= 65535):
        raise InputConfigError(f"push uri port out of range: {number}")
    return (host or "0.0.0.0", number)


def create_source(config: InputConfig) -> FrameSource:
    """Builds the adapter for a validated configuration."""
    if config.source_type == "file":
        return VideoFileSource(config.uri)
    if config.source_type in ("rtsp", "http"):
        return StreamSource(config.uri, open_timeout_s=config.open_timeout_s, read_timeout_s=config.read_timeout_s)
    if config.source_type == "push":
        # Imported here: the receiver pulls in the http server machinery, and a worker reading a
        # video file has no reason to carry it.
        from controlpark_anpr.ingest.receiver import PushFrameSource

        host, port = parse_push_uri(config.uri)
        return PushFrameSource(host=host, port=port, read_timeout_s=config.read_timeout_s)
    raise InputConfigError(f"no adapter for source_type {config.source_type!r}")
