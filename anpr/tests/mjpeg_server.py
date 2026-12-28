"""In-process MJPEG-over-HTTP server for tests — behaves like a network camera / phone IP-camera app.

Frame k (counted across all connections) is a solid image of brightness (k * LEVEL_STEP) % 256, so the
receiver can recover the order from pixels. Each connection serves `frames_per_connection` frames and then
closes (simulating a dropped stream); `None` streams until the server stops.
"""

from __future__ import annotations

import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import cv2
import numpy as np

LEVEL_STEP = 8


class MjpegServer:
    def __init__(self, *, frames_per_connection: int | None = None, fps: float = 30.0, size: tuple[int, int] = (64, 48)) -> None:
        self.frames_per_connection = frames_per_connection
        self.interval = 1.0 / fps
        self.size = size
        self.connections = 0
        self._next = 0
        self._lock = threading.Lock()
        self._stopping = threading.Event()
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:  # noqa: A002 - stdlib signature
                pass

            def do_GET(self) -> None:
                with server._lock:
                    server.connections += 1
                self.send_response(200)
                self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
                self.end_headers()
                sent = 0
                while not server._stopping.is_set():
                    if server.frames_per_connection is not None and sent >= server.frames_per_connection:
                        return
                    with server._lock:
                        index = server._next
                        server._next += 1
                    width, height = server.size
                    ok, jpg = cv2.imencode(".jpg", np.full((height, width, 3), (index * LEVEL_STEP) % 256, np.uint8))
                    assert ok
                    data = jpg.tobytes()
                    try:
                        self.wfile.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: %d\r\n\r\n" % len(data) + data + b"\r\n")
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        return
                    sent += 1
                    time.sleep(server.interval)

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._httpd.daemon_threads = True
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self._httpd.server_address[1]}/stream.mjpg"

    def __enter__(self) -> MjpegServer:
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._stopping.set()
        self._httpd.shutdown()
        self._httpd.server_close()


def level_to_index(image: np.ndarray) -> int:
    return round(float(image.mean()) / LEVEL_STEP)


PERIOD = 256 // LEVEL_STEP  # the brightness counter wraps every 32 frames


def unwrap(indices: list[int]) -> list[int]:
    """Undoes the 32-frame wrap-around, assuming fewer than 32 frames pass between two observations."""
    out: list[int] = []
    for value in indices:
        if not out:
            out.append(value)
            continue
        step = (value - out[-1]) % PERIOD
        out.append(out[-1] + (step if step else PERIOD))
    return out
