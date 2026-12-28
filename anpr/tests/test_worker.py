"""Worker: config validation, licence guard, outbox/health output, stall watchdog, and a real-model run."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from conftest import MakeVideo
from jsonschema import Draft202012Validator

from controlpark_anpr.engine import FrameResult
from controlpark_anpr.models import MODELS_DIR, load_registry
from controlpark_anpr.stages import Box
from controlpark_anpr.tracking import Sighting, VehicleObservation
from controlpark_anpr.worker import EXIT_CONFIG, EXIT_OK, EXIT_STALLED, Worker, WorkerConfig, WorkerConfigError, main

GATE = "01920000-0000-7000-8000-00000000000d"
SCHEMA = json.loads((Path(__file__).resolve().parents[2] / "test-vectors" / "schemas" / "plate-sighted-payload.schema.json").read_text(encoding="utf-8"))
VALIDATOR = Draft202012Validator(SCHEMA)


def config_dict(video: Path, tmp: Path, **overrides: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "camera": {"source_id": "entry-1", "source_type": "file", "uri": str(video)},
        "gate_id": GATE,
        "direction": "in",
        "models": {"vehicle": "yolox-nano-coco", "plate": "yolo-v9-t-384-plate", "ocr": "cct-s-v2-global-ocr"},
        "output": {"events_path": str(tmp / "out" / "events.jsonl"), "crops_dir": str(tmp / "out" / "crops")},
        "health": {"path": str(tmp / "out" / "health.json"), "interval_s": 0.2, "stall_timeout_s": 5},
    }
    data.update(overrides)
    return data


class ScriptedEngine:
    """Stands in for the model stack: every frame shows one car reading MNA1234."""

    def __init__(self, delay_s: float = 0.0) -> None:
        self.delay_s = delay_s

    def process(self, image: np.ndarray) -> FrameResult:
        time.sleep(self.delay_s)
        obs = VehicleObservation(Box(10, 10, 60, 40), "car", 0.9, plate_text="MNA1234", plate_confidence=0.95, plate_crop=image[:8, :16])
        return FrameResult([obs], [], [], {"vehicle_ms": 1.0, "plate_ms": 1.0, "ocr_ms": 1.0, "total_ms": 3.0})


def test_config_validation_rejects_bad_values(tmp_path: Path) -> None:
    good = config_dict(tmp_path / "v.avi", tmp_path)
    for broken in ({"direction": "up"}, {"backend": "cuda"}, {"plate_search": "everywhere"}, {"camera": {"source_id": "x", "source_type": "file"}}):
        with pytest.raises(WorkerConfigError):
            WorkerConfig.from_mapping({**good, **broken})
    with pytest.raises(WorkerConfigError):
        WorkerConfig.from_mapping({k: v for k, v in good.items() if k != "models"})


def test_worker_writes_valid_payloads_health_and_crops(make_video: MakeVideo, tmp_path: Path) -> None:
    config = WorkerConfig.from_mapping(config_dict(make_video(frames=12), tmp_path))
    worker = Worker(config, ScriptedEngine())  # type: ignore[arg-type]
    assert worker.run() == EXIT_OK
    records = [json.loads(line) for line in config.events_path.read_text(encoding="utf-8").splitlines()]
    assert len(records) == 1  # one vehicle → exactly one sighting
    payload = records[0]["payload"]
    assert not list(VALIDATOR.iter_errors(payload))
    assert (payload["plate"], payload["direction"], records[0]["reason"]) == ("MNA-1234", "in", "early-consensus")
    assert (config.crops_dir / Path(payload["imageRef"]).name).is_file()  # type: ignore[operator]
    health = json.loads(config.health_path.read_text(encoding="utf-8"))
    assert health["frames_processed"] == 12 and health["sightings_emitted"] == 1
    assert health["input"]["state"] == "stopped" and health["stage_latency_ms"]["total_ms"]["n"] == 12


def test_watchdog_stops_a_stalled_worker(make_video: MakeVideo, tmp_path: Path) -> None:
    data = config_dict(make_video(frames=30), tmp_path)
    data["health"] = {**data["health"], "stall_timeout_s": 0.3}
    worker = Worker(WorkerConfig.from_mapping(data), ScriptedEngine(delay_s=0.0))  # type: ignore[arg-type]
    original = worker.engine.process

    def hang_on_third(image: np.ndarray) -> FrameResult:
        if worker.frames_processed == 2:
            time.sleep(1.5)  # a stuck inference call
        return original(image)

    worker.engine.process = hang_on_third  # type: ignore[method-assign]
    started = time.monotonic()
    assert worker.run() == EXIT_STALLED
    assert time.monotonic() - started < 10
    assert worker.frames_processed < 30


def _free_port() -> int:
    import socket

    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def test_health_endpoint_serves_the_snapshot_on_loopback(make_video: MakeVideo, tmp_path: Path) -> None:
    import threading
    import urllib.error
    import urllib.request

    data = config_dict(make_video(frames=30), tmp_path)
    port = _free_port()
    data["health"] = {**data["health"], "http_port": port}
    worker = Worker(WorkerConfig.from_mapping(data), ScriptedEngine(delay_s=0.05))  # type: ignore[arg-type]
    runner = threading.Thread(target=worker.run)
    runner.start()
    snapshot: dict[str, Any] = {}
    deadline = time.monotonic() + 10
    while not snapshot and time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as response:
                assert response.status == 200
                snapshot = json.loads(response.read())
        except (urllib.error.URLError, ConnectionError):
            time.sleep(0.05)
    runner.join(timeout=20)
    assert snapshot["source_id"] == "entry-1" and "stage_latency_ms" in snapshot
    with pytest.raises(urllib.error.URLError):  # server is closed after the run
        urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1)


def test_motion_gate_skips_unchanged_frames(make_video: MakeVideo, tmp_path: Path) -> None:
    data = config_dict(make_video(frames=30), tmp_path, motion={"enabled": True, "max_idle_s": 60})
    worker = Worker(WorkerConfig.from_mapping(data), ScriptedEngine())  # type: ignore[arg-type]
    assert worker.run() == EXIT_OK
    # brightness rises 8 levels per frame: the gate fires once the change since the last processed frame exceeds 25
    assert worker.frames_skipped_no_motion > 0 and worker.frames_processed + worker.frames_skipped_no_motion == 30
    health = json.loads(worker.config.health_path.read_text(encoding="utf-8"))
    assert health["frames_skipped_no_motion"] == worker.frames_skipped_no_motion


def _sighting(plate: str | None, decided_ms: int, track_id: int) -> Sighting:
    return Sighting(track_id=track_id, source_id="entry-1", first_sequence=1, last_sequence=3, first_seen_ms=decided_ms - 500,
                    decided_at_ms=decided_ms, frames_seen=3, vehicle_type="car", plate=plate, plate_raw="MNA1234",
                    confidence=0.8, votes=3, readings=3, reason="early-consensus")


def test_same_plate_again_within_the_window_is_counted_once(tmp_path: Path) -> None:
    """One vehicle re-acquired after an occlusion must not be billed twice; a later visit still counts."""
    config = WorkerConfig.from_mapping(config_dict(tmp_path / "v.avi", tmp_path, dedupe_window_s=30))
    worker = Worker(config, ScriptedEngine())  # type: ignore[arg-type]
    config.events_path.parent.mkdir(parents=True, exist_ok=True)
    with config.events_path.open("a", encoding="utf-8") as events:
        for index, (plate, decided) in enumerate([("MNA-1234", 1_000), ("MNA-1234", 6_000), ("MNA-1234", 60_000), (None, 61_000), (None, 62_000)]):
            worker._emit(_sighting(plate, decided, index + 1), events)
    records = [json.loads(line) for line in config.events_path.read_text(encoding="utf-8").splitlines()]
    assert [r["payload"]["plate"] for r in records] == ["MNA-1234", "MNA-1234", None, None]  # the 5 s repeat dropped
    assert worker.duplicates_suppressed == 1 and worker.sightings == 4


def test_dedupe_can_be_switched_off(tmp_path: Path) -> None:
    config = WorkerConfig.from_mapping(config_dict(tmp_path / "v.avi", tmp_path, dedupe_window_s=0))
    worker = Worker(config, ScriptedEngine())  # type: ignore[arg-type]
    config.events_path.parent.mkdir(parents=True, exist_ok=True)
    with config.events_path.open("a", encoding="utf-8") as events:
        worker._emit(_sighting("MNA-1234", 1_000, 1), events)
        worker._emit(_sighting("MNA-1234", 2_000, 2), events)
    assert len(config.events_path.read_text(encoding="utf-8").splitlines()) == 2 and worker.duplicates_suppressed == 0


def test_orphan_plate_threshold_is_configurable(tmp_path: Path) -> None:
    base = config_dict(tmp_path / "v.avi", tmp_path)
    assert WorkerConfig.from_mapping(base).orphan_plate_threshold == 0.5
    assert WorkerConfig.from_mapping({**base, "thresholds": {"orphan_plate": None}}).orphan_plate_threshold is None
    assert WorkerConfig.from_mapping({**base, "thresholds": {"orphan_plate": 0.7}}).orphan_plate_threshold == 0.7


def test_invalid_motion_policy_is_a_config_error(tmp_path: Path) -> None:
    with pytest.raises(WorkerConfigError):
        WorkerConfig.from_mapping(config_dict(tmp_path / "v.avi", tmp_path, motion={"enabled": True, "pixel_threshold": 0}))
    with pytest.raises(WorkerConfigError):
        WorkerConfig.from_mapping(config_dict(tmp_path / "v.avi", tmp_path, motion={"sensitivity": 3}))


def test_cli_refuses_internal_evaluation_models_without_opt_in(make_video: MakeVideo, tmp_path: Path) -> None:
    path = tmp_path / "camera.json"
    path.write_text(json.dumps(config_dict(make_video(frames=2), tmp_path)), encoding="utf-8")
    assert main(["--config", str(path)]) == EXIT_CONFIG


def _models_present(*ids: str) -> bool:
    registry = load_registry()
    return all((MODELS_DIR / registry[i].file).is_file() for i in ids)


@pytest.mark.integration
@pytest.mark.skipif(not _models_present("yolox-nano-coco", "yolo-v9-t-384-plate", "cct-s-v2-global-ocr"), reason="models not downloaded")
def test_cli_end_to_end_with_real_models(tmp_path: Path) -> None:
    import cv2

    # A synthetic scene: grey road, a dark box as a 'vehicle' — the models may or may not fire; the test checks
    # the process contract (exit code, valid outputs, health), not detection accuracy.
    video = tmp_path / "scene.avi"
    writer = cv2.VideoWriter(str(video), cv2.VideoWriter_fourcc(*"MJPG"), 10.0, (640, 480))
    for i in range(10):
        frame = np.full((480, 640, 3), 90, np.uint8)
        cv2.rectangle(frame, (150 + i * 5, 150), (450 + i * 5, 380), (40, 40, 40), -1)
        writer.write(frame)
    writer.release()
    path = tmp_path / "camera.json"
    path.write_text(json.dumps(config_dict(video, tmp_path, allow_internal_evaluation_models=True)), encoding="utf-8")
    assert main(["--config", str(path)]) == EXIT_OK
    health = json.loads((tmp_path / "out" / "health.json").read_text(encoding="utf-8"))
    assert health["frames_processed"] == 10 and health["stage_latency_ms"]["total_ms"]["n"] == 10
    for line in (tmp_path / "out" / "events.jsonl").read_text(encoding="utf-8").splitlines():
        assert not list(VALIDATOR.iter_errors(json.loads(line)["payload"]))
