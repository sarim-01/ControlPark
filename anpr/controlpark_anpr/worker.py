"""Per-camera ANPR worker: ingest → engine → tracker → PlateSighted payloads, with health and a stall watchdog.

    uv run python -m controlpark_anpr.worker --config camera.json [--max-frames N]

One process per camera. Output goes to a JSON-lines outbox (append + fsync per
sighting) until the site server's localhost WebSocket exists (Phase 3). A heartbeat file is rewritten
atomically every `health.interval_s`; with `health.http_port` the same snapshot is served at
http://127.0.0.1:<port>/health (200 healthy, 503 otherwise; loopback only). If a RUNNING input makes no
progress (no frame processed or skipped by the motion gate) for `health.stall_timeout_s`, the watchdog stops
the worker with exit code 3 so a supervisor restarts it. Optional `motion` gating skips inference on unchanged
frames. Logs are JSON lines on stderr. Exit codes: 0 stopped/ended, 2 configuration error, 3 stalled, 4 input ERROR.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import statistics
import sys
import threading
import time
from collections import deque
from collections.abc import Mapping
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import cv2

from controlpark_anpr.engine import AnprEngine, PlateSearch
from controlpark_anpr.ingest import InputConfig, InputConfigError, InputPipeline, InputState
from controlpark_anpr.models import ModelPolicyError, resolve_model
from controlpark_anpr.motion import MotionGate, MotionPolicy
from controlpark_anpr.runtime import BACKENDS, Backend
from controlpark_anpr.sighting import Direction, to_plate_sighted_payload
from controlpark_anpr.stages import UnsupportedModelError, build_plate_detector, build_plate_reader, build_vehicle_detector
from controlpark_anpr.tracking import PlateTracker, Sighting, TrackerPolicy, VotingPolicy

LOG = logging.getLogger("controlpark.anpr.worker")

EXIT_OK, EXIT_CONFIG, EXIT_STALLED, EXIT_INPUT_ERROR = 0, 2, 3, 4


class WorkerConfigError(ValueError):
    pass


@dataclass(frozen=True, slots=True)
class WorkerConfig:
    camera: InputConfig
    gate_id: str
    direction: Direction
    vehicle_model: str
    plate_model: str
    ocr_model: str
    backend: Backend
    threads: int | None
    allow_internal_evaluation_models: bool
    plate_search: PlateSearch
    vehicle_threshold: float
    plate_threshold: float
    tracker: TrackerPolicy
    voting: VotingPolicy
    events_path: Path
    crops_dir: Path | None
    health_path: Path
    health_interval_s: float
    stall_timeout_s: float
    health_http_port: int | None = None
    motion: MotionPolicy = field(default_factory=MotionPolicy)
    orphan_plate_threshold: float | None = 0.5  # full-frame search: plates outside every vehicle; None = drop them
    ocr_crop_pad: float = 0.05
    dedupe_window_s: float = 30.0  # same plate again on this camera within the window = same vehicle, not a second one

    @classmethod
    def from_mapping(cls, data: Mapping[str, Any], *, base_dir: Path = Path(".")) -> WorkerConfig:
        def need(mapping: Mapping[str, Any], key: str) -> Any:
            if key not in mapping:
                raise WorkerConfigError(f"missing key: {key}")
            return mapping[key]

        try:
            models, output, health = need(data, "models"), need(data, "output"), data.get("health", {})
            tracker_options: Mapping[str, Any] = data.get("tracker", {})
            voting_options: Mapping[str, Any] = data.get("voting", {})
            motion_options: Mapping[str, Any] = data.get("motion", {})
            backend = data.get("backend", "onnxruntime")
            if backend not in BACKENDS:
                raise WorkerConfigError(f"backend must be one of {BACKENDS}")
            direction = need(data, "direction")
            if direction not in ("in", "out"):
                raise WorkerConfigError("direction must be 'in' or 'out'")
            plate_search = data.get("plate_search", "vehicle-crops")
            if plate_search not in ("vehicle-crops", "full-frame"):
                raise WorkerConfigError("plate_search must be 'vehicle-crops' or 'full-frame'")
            def resolve(value: str) -> Path:
                path = Path(value)
                return path if path.is_absolute() else base_dir / path

            return cls(
                camera=InputConfig.from_mapping(need(data, "camera")),
                gate_id=str(need(data, "gate_id")),
                direction=direction,
                vehicle_model=str(need(models, "vehicle")),
                plate_model=str(need(models, "plate")),
                ocr_model=str(need(models, "ocr")),
                backend=backend,
                threads=data.get("threads"),
                allow_internal_evaluation_models=bool(data.get("allow_internal_evaluation_models", False)),
                plate_search=plate_search,
                vehicle_threshold=float(data.get("thresholds", {}).get("vehicle", 0.3)),
                plate_threshold=float(data.get("thresholds", {}).get("plate", 0.25)),
                tracker=TrackerPolicy(**tracker_options),
                voting=VotingPolicy(**voting_options),
                events_path=resolve(need(output, "events_path")),
                crops_dir=resolve(output["crops_dir"]) if output.get("crops_dir") else None,
                health_path=resolve(health.get("path", "health.json")),
                health_interval_s=float(health.get("interval_s", 5.0)),
                stall_timeout_s=float(health.get("stall_timeout_s", 30.0)),
                health_http_port=int(health["http_port"]) if health.get("http_port") else None,
                motion=MotionPolicy(**motion_options),
                orphan_plate_threshold=_optional_float(data.get("thresholds", {}), "orphan_plate", 0.5),
                ocr_crop_pad=float(data.get("thresholds", {}).get("ocr_crop_pad", 0.05)),
                dedupe_window_s=float(data.get("dedupe_window_s", 30.0)),
            )
        except (InputConfigError, TypeError, ValueError) as error:
            raise WorkerConfigError(str(error)) from error


def build_engine(config: WorkerConfig) -> AnprEngine:
    allow = config.allow_internal_evaluation_models
    specs = {stage: resolve_model(model_id, allow_internal_evaluation=allow)
             for stage, model_id in (("vehicle", config.vehicle_model), ("plate", config.plate_model), ("ocr", config.ocr_model))}
    try:
        vehicles = build_vehicle_detector(specs["vehicle"], config.backend, score_threshold=config.vehicle_threshold, threads=config.threads)
        plates = build_plate_detector(specs["plate"], config.backend, score_threshold=config.plate_threshold, threads=config.threads)
        reader = build_plate_reader(specs["ocr"], config.backend, threads=config.threads)
    except UnsupportedModelError as error:
        raise WorkerConfigError(str(error)) from error
    return AnprEngine(vehicles, plates, reader, plate_search=config.plate_search, orphan_min_score=config.orphan_plate_threshold,
                      ocr_crop_pad=config.ocr_crop_pad)


class JsonLogFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry = {"ts": round(record.created, 3), "level": record.levelname, "msg": record.getMessage(), **getattr(record, "fields", {})}
        return json.dumps(entry, default=str)


def _atomic_write_json(path: Path, data: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, indent=1, default=str), encoding="utf-8")
    os.replace(tmp, path)


class Worker:
    def __init__(self, config: WorkerConfig, engine: AnprEngine, *, pipeline: InputPipeline | None = None) -> None:
        self.config = config
        self.engine = engine
        self.pipeline = pipeline or InputPipeline.from_config(config.camera, on_state_change=self._on_state)
        self.tracker = PlateTracker(config.camera.source_id, tracker=config.tracker, voting=config.voting)
        self.frames_processed = 0
        self.frames_skipped_no_motion = 0
        self.sightings = 0
        self.duplicates_suppressed = 0
        self._last_emitted_ms: dict[str, int] = {}
        self.gate = MotionGate(config.motion)
        self._http: ThreadingHTTPServer | None = None
        self.stalled = False
        self._timings: deque[dict[str, float]] = deque(maxlen=200)
        self._last_progress = time.monotonic()
        self._stop = threading.Event()
        self._started_at = time.time()

    def _on_state(self, change: Any) -> None:
        LOG.info("input state", extra={"fields": {"from": change.previous, "to": change.current, "reason": change.reason}})

    def request_stop(self) -> None:
        self._stop.set()
        self.pipeline.stop()

    def health(self) -> dict[str, Any]:
        stats: dict[str, Any] = {}
        for key in ("vehicle_ms", "plate_ms", "ocr_ms", "total_ms"):
            values = sorted(t[key] for t in self._timings if key in t)
            if values:
                stats[key] = {"p50": round(statistics.median(values), 1), "p95": round(values[min(len(values) - 1, int(0.95 * len(values)))], 1), "n": len(values)}
        return {
            "source_id": self.config.camera.source_id,
            "input": _dataclass_dict(self.pipeline.health()),
            "frames_processed": self.frames_processed,
            "frames_skipped_no_motion": self.frames_skipped_no_motion,
            "sightings_emitted": self.sightings,
            "duplicates_suppressed": self.duplicates_suppressed,
            "active_tracks": self.tracker.active_tracks,
            "seconds_since_progress": round(time.monotonic() - self._last_progress, 1),
            "stage_latency_ms": stats,
            "backend": self.config.backend,
            "uptime_s": round(time.time() - self._started_at, 1),
            "stalled": self.stalled,
        }

    def _watchdog(self) -> None:
        while not self._stop.wait(min(1.0, self.config.stall_timeout_s / 4)):
            if self.pipeline.state is InputState.RUNNING and time.monotonic() - self._last_progress > self.config.stall_timeout_s:
                self.stalled = True
                LOG.error("stall detected; stopping for supervisor restart", extra={"fields": {"stall_timeout_s": self.config.stall_timeout_s}})
                self.request_stop()
                return

    def healthy(self) -> bool:
        return not self.stalled and self.pipeline.state in (InputState.RUNNING, InputState.STARTING, InputState.DEGRADED)

    def _serve_health(self, port: int) -> None:
        worker = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                if self.path.split("?")[0] != "/health":
                    self.send_error(404)
                    return
                body = json.dumps(worker.health(), default=str).encode("utf-8")
                self.send_response(200 if worker.healthy() else 503)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args: object) -> None:
                pass

        self._http = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self._http.daemon_threads = True
        threading.Thread(target=self._http.serve_forever, daemon=True).start()
        LOG.info("health endpoint", extra={"fields": {"url": f"http://127.0.0.1:{self._http.server_address[1]}/health"}})

    def _heartbeat(self) -> None:
        while not self._stop.wait(self.config.health_interval_s):
            _atomic_write_json(self.config.health_path, self.health())

    def _is_duplicate(self, sighting: Sighting) -> bool:
        """A vehicle read twice (e.g. tracked, lost behind an obstruction, then re-acquired) must not be billed twice."""
        if sighting.plate is None or self.config.dedupe_window_s <= 0:
            return False
        previous = self._last_emitted_ms.get(sighting.plate)
        self._last_emitted_ms[sighting.plate] = sighting.decided_at_ms
        return previous is not None and 0 <= sighting.decided_at_ms - previous <= self.config.dedupe_window_s * 1000

    def _emit(self, sighting: Sighting, events) -> None:  # type: ignore[no-untyped-def]
        if self._is_duplicate(sighting):
            self.duplicates_suppressed += 1
            LOG.info("duplicate sighting suppressed", extra={"fields": {"plate": sighting.plate, "track_id": sighting.track_id,
                                                                        "window_s": self.config.dedupe_window_s}})
            return
        image_ref = None
        if self.config.crops_dir is not None and sighting.best_crop is not None:
            self.config.crops_dir.mkdir(parents=True, exist_ok=True)
            name = f"{self.config.camera.source_id}-{sighting.first_sequence}-{sighting.track_id}.jpg"
            cv2.imwrite(str(self.config.crops_dir / name), sighting.best_crop)
            image_ref = f"crops/{name}"
        payload = to_plate_sighted_payload(sighting, gate_id=self.config.gate_id, camera_id=self.config.camera.source_id,
                                           direction=self.config.direction, image_ref=image_ref)
        record = {"payload": payload, "track_id": sighting.track_id, "reason": sighting.reason, "frames_seen": sighting.frames_seen,
                  "votes": sighting.votes, "readings": sighting.readings, "first_seen_ms": sighting.first_seen_ms, "decided_at_ms": sighting.decided_at_ms}
        events.write(json.dumps(record) + "\n")
        events.flush()
        os.fsync(events.fileno())
        self.sightings += 1
        LOG.info("sighting", extra={"fields": {"plate": payload["plate"], "confidence": payload["confidence"], "reason": sighting.reason}})

    def run(self, *, max_frames: int | None = None) -> int:
        self.config.events_path.parent.mkdir(parents=True, exist_ok=True)
        threads = [threading.Thread(target=self._watchdog, daemon=True), threading.Thread(target=self._heartbeat, daemon=True)]
        for thread in threads:
            thread.start()
        if self.config.health_http_port:
            self._serve_health(self.config.health_http_port)
        try:
            with self.config.events_path.open("a", encoding="utf-8") as events:
                for frame in self.pipeline.frames():
                    if not self.gate.should_process(frame.image, frame.timestamp_s):
                        self.frames_skipped_no_motion += 1
                        self._last_progress = time.monotonic()
                        continue
                    result = self.engine.process(frame.image)
                    self._timings.append(result.timings_ms)
                    self.frames_processed += 1
                    self._last_progress = time.monotonic()
                    for sighting in self.tracker.update(frame.sequence, frame.captured_at_ms, result.observations):
                        self._emit(sighting, events)
                    if max_frames is not None and self.frames_processed >= max_frames:
                        self.pipeline.stop()
                for sighting in self.tracker.flush(int(time.time() * 1000)):
                    self._emit(sighting, events)
        finally:
            self._stop.set()
            _atomic_write_json(self.config.health_path, self.health())
            if self._http is not None:
                self._http.shutdown()
                self._http.server_close()
        if self.stalled:
            return EXIT_STALLED
        return EXIT_INPUT_ERROR if self.pipeline.state is InputState.ERROR else EXIT_OK


def _optional_float(mapping: Mapping[str, Any], key: str, default: float) -> float | None:
    value = mapping.get(key, default)
    return None if value is None else float(value)


def _dataclass_dict(obj: Any) -> dict[str, Any]:
    return {name: (str(getattr(obj, name)) if name == "state" else getattr(obj, name)) for name in obj.__dataclass_fields__}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ControlPark per-camera ANPR worker")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--max-frames", type=int, default=None)
    args = parser.parse_args(argv)
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(JsonLogFormatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
    try:
        config = WorkerConfig.from_mapping(json.loads(args.config.read_text(encoding="utf-8")), base_dir=args.config.parent)
        engine = build_engine(config)
    except (WorkerConfigError, ModelPolicyError, OSError, ValueError, KeyError) as error:
        LOG.error("configuration error", extra={"fields": {"error": str(error)}})
        return EXIT_CONFIG
    worker = Worker(config, engine)
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: worker.request_stop())
    LOG.info("worker started", extra={"fields": {"source_id": config.camera.source_id, "backend": config.backend, "plate_search": config.plate_search}})
    code = worker.run(max_frames=args.max_frames)
    LOG.info("worker stopped", extra={"fields": {"exit_code": code, "frames": worker.frames_processed, "sightings": worker.sightings}})
    return code


if __name__ == "__main__":
    sys.exit(main())
