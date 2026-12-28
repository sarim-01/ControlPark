"""Phone camera receiver: a push source that the camera dials instead of the other way round.

Every other adapter in this package *pulls* — the worker opens an RTSP or HTTP URL and reads from it.
A phone cannot be pulled from reliably: its address changes with the DHCP lease, many Wi-Fi networks
isolate clients from each other, and a phone behind a hotspot has no reachable inbound port at all.
So the laptop listens and the phone connects to it.

That is a transport difference, not an architectural one. `PushFrameSource` satisfies the same
`FrameSource` protocol as `StreamSource`, so the pipeline, the sampler, the health model and every
ANPR stage downstream are unchanged and cannot tell the difference. Replacing the phone with an RTSP
camera later is a configuration change, not a rewrite.

Transport: one HTTP POST per JPEG frame to `/frame`. Deliberately the dullest option available —
it needs no dependency beyond the standard library, survives any Wi-Fi that permits outbound HTTP,
reconnects for free because each frame is independent, and can be tested with curl. A WebSocket or
multipart stream would use less overhead and can be dropped in behind this same class if a real
deployment ever needs it; at 640x480 and 15 fps this moves about 600 KB/s, which a local network
does not notice.

Like `StreamSource`, only the newest frame is kept. A consumer slower than the camera gets a fresh
frame rather than an ever-growing backlog, which is what keeps "vehicle at gate → plate on booth"
latency bounded.
"""

from __future__ import annotations

import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast

import cv2
import numpy as np

from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.ingest.sources import RawFrame, SourceReadError, SourceUnavailableError

# A phone that sends a 20 MB "frame" is broken or hostile; either way the receiver should not try to
# decode it. A 4K JPEG at high quality is comfortably under 4 MB.
MAX_FRAME_BYTES = 8 * 1024 * 1024
MIN_FRAME_BYTES = 128


@dataclass
class ReceiverHealth:
    """What the receiver knows about the camera on the other end.

    Counted here rather than inferred downstream: the difference between "the phone is sending
    frames the pipeline is too slow to use" and "the phone stopped sending" is invisible to ANPR,
    and it is the first thing worth knowing when a gate goes quiet.
    """

    frames_received: int = 0
    frames_delivered: int = 0
    # Received but never read, because a newer frame arrived first. Normal, and worth watching:
    # a large number means the pipeline is slower than the camera.
    frames_superseded: int = 0
    decode_errors: int = 0
    rejected_requests: int = 0
    bytes_received: int = 0
    last_frame_at: float | None = None
    last_client: str | None = None
    last_error: str | None = None
    started_at: float = field(default_factory=time.time)

    def snapshot(self) -> dict[str, Any]:
        now = time.time()
        idle = None if self.last_frame_at is None else round(now - self.last_frame_at, 3)
        return {
            "frames_received": self.frames_received,
            "frames_delivered": self.frames_delivered,
            "frames_superseded": self.frames_superseded,
            "decode_errors": self.decode_errors,
            "rejected_requests": self.rejected_requests,
            "bytes_received": self.bytes_received,
            "seconds_since_last_frame": idle,
            "last_client": self.last_client,
            "last_error": self.last_error,
            "uptime_s": round(now - self.started_at, 1),
        }


class PushFrameSource:
    """Listens for frames pushed by a camera app and hands them to the pipeline.

    `reconnectable` is False on purpose. There is nothing for the pipeline to reopen: the listening
    socket stays up whether or not a phone is connected, and a phone that goes away and comes back
    simply resumes posting. A read timeout here means "no camera is sending", which the pipeline's
    own health model already reports, and tearing down the listener would only make the phone's
    reconnect fail.
    """

    reconnectable = False

    def __init__(
        self,
        *,
        host: str = "0.0.0.0",
        port: int = 8081,
        read_timeout_s: float = 5.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._host = host
        self._port = port
        self._read_timeout_s = read_timeout_s
        self._clock = clock
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._cond = threading.Condition()
        self._latest: RawFrame | None = None
        self._latest_seq = 0
        self._delivered_seq = 0
        self.health = ReceiverHealth()

    # ---- FrameSource ---------------------------------------------------------------------------

    @property
    def port(self) -> int:
        """The bound port. Meaningful after `open()` when port 0 was requested."""
        return self._server.server_address[1] if self._server is not None else self._port

    def open(self) -> None:
        self.close()
        receiver = self
        try:
            server = _ReceiverServer((self._host, self._port), _make_handler(receiver))
        except OSError as error:
            raise SourceUnavailableError(f"cannot listen on {self._host}:{self._port}: {error}") from error
        server.daemon_threads = True
        self._server = server
        self._thread = threading.Thread(target=server.serve_forever, name="camera-receiver", daemon=True)
        self._thread.start()

    def read(self) -> RawFrame:
        if self._server is None:
            raise RuntimeError("read() called on a receiver that is not open")
        deadline = time.monotonic() + self._read_timeout_s
        with self._cond:
            while self._latest_seq == self._delivered_seq:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise SourceReadError(f"no frame from the camera within {self._read_timeout_s:g}s")
                self._cond.wait(remaining)
            self._delivered_seq = self._latest_seq
            self.health.frames_delivered += 1
            assert self._latest is not None
            return self._latest

    def close(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None
        with self._cond:
            self._latest, self._latest_seq, self._delivered_seq = None, 0, 0

    # ---- used by the request handler -----------------------------------------------------------

    def accept(self, jpeg: bytes, client: str) -> tuple[bool, str]:
        """Decodes and stores one pushed frame. Returns (accepted, message)."""
        if not (MIN_FRAME_BYTES <= len(jpeg) <= MAX_FRAME_BYTES):
            self.health.rejected_requests += 1
            self.health.last_error = f"frame of {len(jpeg)} bytes is outside the accepted range"
            return False, self.health.last_error

        buffer = np.frombuffer(jpeg, dtype=np.uint8)
        decoded = cv2.imdecode(buffer, cv2.IMREAD_COLOR)
        if decoded is None or decoded.ndim != 3 or decoded.shape[2] != 3:
            self.health.decode_errors += 1
            self.health.last_error = "frame could not be decoded as a colour JPEG"
            return False, self.health.last_error

        frame = RawFrame(image=cast(Image, decoded), timestamp_s=self._clock())
        with self._cond:
            # A frame that was never read is superseded, not lost: the pipeline wanted the newest.
            if self._latest_seq != self._delivered_seq:
                self.health.frames_superseded += 1
            self._latest = frame
            self._latest_seq += 1
            self.health.frames_received += 1
            self.health.bytes_received += len(jpeg)
            self.health.last_frame_at = time.time()
            self.health.last_client = client
            self.health.last_error = None
            self._cond.notify_all()
        return True, "ok"

    def latest_jpeg_size(self) -> int:
        with self._cond:
            return 0 if self._latest is None else int(self._latest.image.size)


class _ReceiverServer(ThreadingHTTPServer):
    """A listener that refuses to share its port.

    `ThreadingHTTPServer` sets SO_REUSEADDR, which on POSIX only skips the TIME_WAIT wait. On Windows
    it means something else entirely: a second socket may bind a port another process is already
    listening on, and the two then split incoming connections between them at random. For a camera
    receiver that would silently halve the frame rate with no error anywhere, so on Windows the
    option is turned off and a clash is reported as the failure it is.
    """

    allow_reuse_address = os.name != "nt"


def _make_handler(receiver: PushFrameSource) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"  # keep-alive: one TCP connection for the whole session
        server_version = "ControlParkCameraReceiver/1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            """Silence per-request logging: at 15 fps it would bury everything else."""

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            import json

            payload = json.dumps(body).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def do_POST(self) -> None:  # noqa: N802
            if self.path.rstrip("/") not in ("/frame", ""):
                self._send_json(404, {"error": "post frames to /frame"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(411, {"error": "Content-Length required"})
                return
            if length <= 0 or length > MAX_FRAME_BYTES:
                receiver.health.rejected_requests += 1
                self._send_json(413, {"error": f"frame size {length} not accepted"})
                return
            body = self.rfile.read(length)
            accepted, message = receiver.accept(body, self.client_address[0])
            # 202: the frame was taken. The phone needs to know it arrived, not what ANPR made of it.
            self._send_json(202 if accepted else 400, {"ok": accepted, "message": message})

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0].rstrip("/")
            if path in ("/status", ""):
                self._send_json(200, {"status": "ok", **receiver.health.snapshot()})
                return
            self._send_json(404, {"error": "GET /status or POST /frame"})

    return Handler
