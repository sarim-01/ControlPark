"""T1.1 — input configuration boundary: invalid settings fail early with a controlled error."""

from __future__ import annotations

from typing import Any

import pytest

from controlpark_anpr.ingest import InputConfig, InputConfigError, RetryPolicy

VALID: dict[str, Any] = {"source_id": "entry-1", "source_type": "file", "uri": "clips/gate.mp4"}


def test_valid_mapping_builds_config_with_defaults() -> None:
    config = InputConfig.from_mapping(VALID)
    assert config.source_id == "entry-1"
    assert config.sample_fps is None
    assert config.retry == RetryPolicy()


def test_retry_policy_from_mapping() -> None:
    config = InputConfig.from_mapping({**VALID, "sample_fps": 10, "retry": {"max_read_retries": 1, "initial_backoff_s": 0.2, "max_backoff_s": 1.0}})
    assert config.sample_fps == 10
    assert config.retry.max_read_retries == 1
    assert config.retry.initial_backoff_s == 0.2


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"source_id": ""}, "source_id"),
        ({"source_id": "bad id with spaces"}, "source_id"),
        ({"source_id": 7}, "source_id"),
        ({"source_type": "webcam"}, "source_type must be one of"),
        ({"source_type": "rtsp"}, "rtsp uri must start with"),
        ({"source_type": "http", "uri": "rtsp://cam/1"}, "http uri must start with"),
        ({"source_type": "rtsp", "uri": "http://cam/1"}, "rtsp uri must start with"),
        ({"open_timeout_s": 0}, "open_timeout_s"),
        ({"read_timeout_s": -1}, "read_timeout_s"),
        ({"read_timeout_s": float("inf")}, "read_timeout_s"),
        ({"uri": ""}, "uri"),
        ({"uri": "   "}, "uri"),
        ({"sample_fps": 0}, "sample_fps"),
        ({"sample_fps": -5}, "sample_fps"),
        ({"sample_fps": float("nan")}, "sample_fps"),
        ({"sample_fps": float("inf")}, "sample_fps"),
        ({"sample_fps": "10"}, "sample_fps"),
        ({"sample_fps": True}, "sample_fps"),
        ({"retry": {"max_read_retries": -1}}, "max_read_retries"),
        ({"retry": {"max_reconnect_attempts": 1.5}}, "max_reconnect_attempts"),
        ({"retry": {"read_retry_delay_s": -0.1}}, "read_retry_delay_s"),
        ({"retry": {"initial_backoff_s": 5, "max_backoff_s": 1}}, "max_backoff_s"),
        ({"retry": {"unknown": 1}}, "unknown retry keys"),
        ({"retry": "fast"}, "retry must be a mapping"),
        ({"extra": 1}, "unknown input configuration keys"),
    ],
)
def test_invalid_configuration_raises_controlled_error(overrides: dict[str, Any], message: str) -> None:
    with pytest.raises(InputConfigError, match=message):
        InputConfig.from_mapping({**VALID, **overrides})


@pytest.mark.parametrize(
    ("source_type", "uri"),
    [("rtsp", "rtsp://10.0.0.5:554/stream1"), ("rtsp", "RTSPS://cam/1"), ("http", "http://192.168.43.1:8080/video"), ("http", "https://cam/mjpg")],
)
def test_stream_source_types_accept_matching_schemes(source_type: str, uri: str) -> None:
    config = InputConfig.from_mapping({"source_id": "gate-1", "source_type": source_type, "uri": uri})
    assert config.source_type == source_type


@pytest.mark.parametrize("missing", ["source_id", "source_type", "uri"])
def test_missing_required_keys(missing: str) -> None:
    data = {k: v for k, v in VALID.items() if k != missing}
    with pytest.raises(InputConfigError, match="missing"):
        InputConfig.from_mapping(data)


def test_non_mapping_rejected() -> None:
    with pytest.raises(InputConfigError):
        InputConfig.from_mapping(["file"])  # type: ignore[arg-type]


def test_config_error_is_a_value_error() -> None:
    assert issubclass(InputConfigError, ValueError)
