"""Phone camera receiver: a push source that the camera dials, over real loopback sockets.

Integration tests: a real HTTP server, real JPEG encoding and decoding, real threads. What stands in
for the phone is an ordinary HTTP client, because that is all the phone is — the Flutter application
posts exactly these bytes to exactly this endpoint.

Assertions check order and content, never exact timing, so they hold on a slow machine.
"""

from __future__ import annotations

import json
import socket
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Iterator

import cv2
import numpy as np
import pytest

from controlpark_anpr.ingest import (
    InputConfig,
    InputPipeline,
    PushFrameSource,
    RetryPolicy,
    SourceReadError,
    create_source,
)
from controlpark_anpr.ingest.sources import parse_push_uri
from controlpark_anpr.ingest.config import InputConfigError

pytestmark = pytest.mark.integration

LEVEL_STEP = 8


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def jpeg(level: int, size: tuple[int, int] = (640, 480)) -> bytes:
    """A solid frame whose brightness encodes its index, so a decoded frame is identifiable."""
    image = np.full((size[1], size[0], 3), level * LEVEL_STEP, dtype=np.uint8)
    ok, buffer = cv2.imencode(".jpg", image)
    assert ok
    return bytes(buffer)


def index_of(image: np.ndarray) -> int:
    return round(float(image.mean()) / LEVEL_STEP)


def post(port: int, body: bytes, path: str = "/frame") -> tuple[int, dict[str, object]]:
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}{path}", data=body, headers={"Content-Type": "image/jpeg"}
    )
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


def get(port: int, path: str = "/status") -> tuple[int, dict[str, object]]:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as response:
            return response.status, json.loads(response.read())
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read())


@pytest.fixture
def receiver() -> Iterator[PushFrameSource]:
    source = PushFrameSource(host="127.0.0.1", port=free_port(), read_timeout_s=2.0)
    source.open()
    try:
        yield source
    finally:
        source.close()


def test_accepts_a_pushed_frame_and_delivers_it(receiver: PushFrameSource) -> None:
    status, body = post(receiver.port, jpeg(3))
    assert status == 202
    assert body["ok"] is True

    frame = receiver.read()
    assert frame.image.shape == (480, 640, 3)
    assert frame.image.dtype == np.uint8
    assert index_of(frame.image) == 3


def test_keeps_only_the_newest_frame(receiver: PushFrameSource) -> None:
    # A consumer slower than the camera must get a fresh frame, not a backlog: an attendant needs
    # the car at the barrier now, not the one that was there ten seconds ago.
    for level in (1, 2, 3, 4, 5):
        assert post(receiver.port, jpeg(level))[0] == 202

    assert index_of(receiver.read().image) == 5
    assert receiver.health.frames_received == 5
    assert receiver.health.frames_delivered == 1
    assert receiver.health.frames_superseded == 4


def test_read_times_out_when_the_camera_goes_quiet(receiver: PushFrameSource) -> None:
    post(receiver.port, jpeg(1))
    receiver.read()
    with pytest.raises(SourceReadError, match="no frame from the camera"):
        receiver.read()


def test_a_phone_that_comes_back_simply_resumes(receiver: PushFrameSource) -> None:
    # The listening socket never goes away, so there is nothing to reconnect to. A phone that lost
    # Wi-Fi and found it again just starts posting, and the source is none the wiser.
    post(receiver.port, jpeg(1))
    assert index_of(receiver.read().image) == 1

    with pytest.raises(SourceReadError):
        receiver.read()  # the gap while the phone was away

    post(receiver.port, jpeg(7))
    assert index_of(receiver.read().image) == 7
    assert receiver.health.frames_received == 2


def test_rejects_undecodable_bytes_without_dying(receiver: PushFrameSource) -> None:
    status, body = post(receiver.port, b"this is not a jpeg" * 20)
    assert status == 400
    assert body["ok"] is False
    assert "decoded" in str(body["message"])
    assert receiver.health.decode_errors == 1

    # The receiver is still perfectly usable: one bad frame from a flaky phone is not an outage.
    assert post(receiver.port, jpeg(2))[0] == 202
    assert index_of(receiver.read().image) == 2


def test_refuses_frames_outside_the_accepted_size(receiver: PushFrameSource) -> None:
    assert post(receiver.port, b"tiny")[0] == 400
    assert receiver.health.rejected_requests >= 1


def test_status_endpoint_reports_what_the_camera_is_doing(receiver: PushFrameSource) -> None:
    post(receiver.port, jpeg(1))
    receiver.read()
    status, body = get(receiver.port)

    assert status == 200
    assert body["status"] == "ok"
    assert body["frames_received"] == 1
    assert body["frames_delivered"] == 1
    assert body["last_client"] == "127.0.0.1"
    assert isinstance(body["seconds_since_last_frame"], float)


def test_unknown_paths_are_refused_clearly(receiver: PushFrameSource) -> None:
    assert get(receiver.port, "/nonsense")[0] == 404
    assert post(receiver.port, jpeg(1), "/nonsense")[0] == 404


def test_concurrent_posts_do_not_corrupt_the_latest_frame(receiver: PushFrameSource) -> None:
    # Two phones, or one phone retrying, must not tear a frame in half.
    def push(level: int) -> None:
        for _ in range(10):
            post(receiver.port, jpeg(level))

    threads = [threading.Thread(target=push, args=(level,)) for level in (2, 4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    frame = receiver.read()
    assert index_of(frame.image) in (2, 4)  # one whole frame, never a mixture
    assert receiver.health.frames_received == 20
    assert receiver.health.decode_errors == 0


def test_the_pipeline_consumes_a_push_source_like_any_other() -> None:
    """The point of the whole exercise: ANPR sees a FrameSource and nothing more."""
    port = free_port()
    config = InputConfig(
        source_id="phone-1",
        source_type="push",
        uri=f"push://127.0.0.1:{port}",
        read_timeout_s=2.0,
        retry=RetryPolicy(max_read_retries=0, max_reconnect_attempts=0),
    )
    source = create_source(config)
    assert isinstance(source, PushFrameSource)

    pipeline = InputPipeline(config, source=source)
    frames: list[int] = []

    def feed() -> None:
        for level in (1, 2, 3):
            # A short pause so the consumer sees each frame rather than only the newest.
            time.sleep(0.05)
            post(port, jpeg(level))

    producer = threading.Thread(target=feed, daemon=True)
    producer.start()
    for frame in pipeline.frames():
        frames.append(index_of(frame.image))
        if len(frames) == 3:
            break
    producer.join()
    pipeline.stop()

    # Breaking out of frames() closes the generator, so the pipeline is already STOPPED here; what
    # matters is that it acquired and emitted every frame without a read failure or a reconnect.
    assert frames == [1, 2, 3]
    health = pipeline.health()
    assert health.frames_acquired == 3
    assert health.frames_emitted == 3
    assert health.consecutive_read_failures == 0
    assert health.reconnect_attempts == 0
    assert health.last_error is None


def test_push_uri_parsing() -> None:
    assert parse_push_uri("push://0.0.0.0:8081") == ("0.0.0.0", 8081)
    assert parse_push_uri("push://192.168.1.10:9000") == ("192.168.1.10", 9000)
    # Bare "push://:8081" binds every interface, which is what a phone on the LAN needs.
    assert parse_push_uri("push://:8081") == ("0.0.0.0", 8081)

    for bad in ("push://0.0.0.0", "push://0.0.0.0:0", "push://host:99999", "push://host:abc"):
        with pytest.raises(InputConfigError):
            parse_push_uri(bad)


def test_a_taken_port_is_reported_not_swallowed() -> None:
    port = free_port()
    first = PushFrameSource(host="127.0.0.1", port=port)
    first.open()
    try:
        second = PushFrameSource(host="127.0.0.1", port=port)
        with pytest.raises(Exception, match="cannot listen"):
            second.open()
    finally:
        first.close()
