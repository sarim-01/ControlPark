"""Configuration boundary for one camera/input source.

All input settings enter through `InputConfig`; invalid settings raise `InputConfigError` here, before
any source is opened, instead of failing later in the frame loop.
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass, field, fields
from typing import Any

# Source types: local video files (development/replay), RTSP (production IP cameras), HTTP/MJPEG
# (network cameras) and "push" — where the camera dials us instead of the other way round, which is
# how the phone camera works. A phone's address moves with its DHCP lease and
# many Wi-Fi networks isolate clients, so it cannot be reliably pulled from.
SUPPORTED_SOURCE_TYPES = ("file", "rtsp", "http", "push")
# A push uri is the address to *listen* on, not one to dial: "push://0.0.0.0:8081".
_URI_SCHEMES = {"rtsp": ("rtsp://", "rtsps://"), "http": ("http://", "https://"), "push": ("push://",)}

_SOURCE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


class InputConfigError(ValueError):
    """Invalid input configuration. Unrecoverable: fix the configuration, retrying will not help."""


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise InputConfigError(message)


def _finite_non_negative(value: float) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


@dataclass(frozen=True, slots=True)
class RetryPolicy:
    """Bounded recovery from temporary failures. Every limit is finite, so a dead source ends in ERROR
    instead of a tight infinite loop."""

    # Consecutive failed reads tolerated on an open source before giving up on it.
    max_read_retries: int = 3
    read_retry_delay_s: float = 0.1
    # Reopen attempts for reconnectable sources (live streams); delays double up to the maximum.
    max_reconnect_attempts: int = 5
    initial_backoff_s: float = 0.5
    max_backoff_s: float = 8.0

    def __post_init__(self) -> None:
        for name in ("max_read_retries", "max_reconnect_attempts"):
            value = getattr(self, name)
            _require(isinstance(value, int) and not isinstance(value, bool) and value >= 0, f"{name} must be an integer >= 0")
        for name in ("read_retry_delay_s", "initial_backoff_s", "max_backoff_s"):
            _require(_finite_non_negative(getattr(self, name)), f"{name} must be a finite number >= 0")
        _require(self.max_backoff_s >= self.initial_backoff_s, "max_backoff_s must be >= initial_backoff_s")


@dataclass(frozen=True, slots=True)
class InputConfig:
    source_id: str
    source_type: str
    uri: str
    # Frames per second forwarded downstream; None forwards every acquired frame.
    sample_fps: float | None = None
    retry: RetryPolicy = field(default_factory=RetryPolicy)
    # Live streams only: bound every blocking network call so a dead camera cannot hang the worker.
    open_timeout_s: float = 5.0
    read_timeout_s: float = 5.0

    def __post_init__(self) -> None:
        _require(isinstance(self.source_id, str) and bool(_SOURCE_ID.match(self.source_id)),
                 "source_id must be 1-64 characters: letters, digits, '.', '_' or '-'")
        _require(self.source_type in SUPPORTED_SOURCE_TYPES,
                 f"source_type must be one of {SUPPORTED_SOURCE_TYPES}, got {self.source_type!r}")
        _require(isinstance(self.uri, str) and self.uri.strip() != "", "uri must be a non-empty string")
        schemes = _URI_SCHEMES.get(self.source_type)
        if schemes is not None:
            _require(self.uri.lower().startswith(schemes), f"{self.source_type} uri must start with one of {schemes}")
        if self.sample_fps is not None:
            _require(_finite_non_negative(self.sample_fps) and self.sample_fps > 0, "sample_fps must be a finite number > 0")
        _require(isinstance(self.retry, RetryPolicy), "retry must be a RetryPolicy")
        for name in ("open_timeout_s", "read_timeout_s"):
            value = getattr(self, name)
            _require(_finite_non_negative(value) and value > 0, f"{name} must be a finite number > 0")

    @classmethod
    def from_mapping(cls, data: Mapping[str, Any]) -> InputConfig:
        """Builds a config from plain data (e.g. parsed JSON). Unknown keys are rejected, not ignored."""
        if not isinstance(data, Mapping):
            raise InputConfigError("input configuration must be a mapping")
        allowed = {f.name for f in fields(cls)}
        unknown = sorted(set(data) - allowed)
        _require(not unknown, f"unknown input configuration keys: {unknown}")
        missing = sorted(name for name in ("source_id", "source_type", "uri") if name not in data)
        _require(not missing, f"missing input configuration keys: {missing}")
        values = dict(data)
        retry = values.pop("retry", None)
        if retry is not None:
            _require(isinstance(retry, Mapping), "retry must be a mapping")
            retry_allowed = {f.name for f in fields(RetryPolicy)}
            unknown_retry = sorted(set(retry) - retry_allowed)
            _require(not unknown_retry, f"unknown retry keys: {unknown_retry}")
            values["retry"] = RetryPolicy(**retry)
        return cls(**values)
