"""End-to-end regression: a synthetic approach clip built from a real Pakistani photo must still produce the
same sighting. This locks in pipeline behaviour (detection → OCR → voting → payload); it is **not** an accuracy
measurement — one hand-picked photo says nothing about accuracy, and the clip is synthetic motion, not video.

Expectations are the behaviour measured on 2026-09-20; a change here means the pipeline changed.
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

import cv2
import pytest

from controlpark_anpr.models import ANPR_ROOT, MODELS_DIR, load_registry

_spec = importlib.util.spec_from_file_location("replay_tool_regression", ANPR_ROOT / "tools" / "replay.py")
assert _spec and _spec.loader
replay = importlib.util.module_from_spec(_spec)
sys.modules["replay_tool_regression"] = replay
_spec.loader.exec_module(replay)

D1 = ANPR_ROOT / "datasets" / "d1-kaggle-ubaid-pk-plates"
MODELS = {"vehicle": "rf-detr-nano-384-coco", "plate": "yolo-v9-t-384-plate", "ocr": "cct-s-v2-global-ocr"}
GATE = "01920000-0000-7000-8000-00000000000d"


def _ready() -> bool:
    if not (D1 / "manifest.json").is_file():
        return False
    registry = load_registry()
    return all((MODELS_DIR / registry[m].file).is_file() for m in MODELS.values())


def _plate(image_id: str) -> tuple[Path, list[int], str]:
    manifest = json.loads((D1 / "manifest.json").read_text(encoding="utf-8"))
    image = next(i for i in manifest["images"] if i["image_id"] == image_id)
    plate = image["vehicles"][0]["plate"]
    return D1 / image["file"], plate["bbox"], plate["text_normalized"]


def _run(tmp_path: Path, image_id: str, expected: list[dict[str, Any]], **overrides: Any) -> int:
    photo, box, _ = _plate(image_id)
    clip = replay.synth_clip(cv2.imread(str(photo), cv2.IMREAD_COLOR), tuple(box), tmp_path / "clip.avi", frames=20, fps=10.0)
    config = {"camera": {"source_id": "regression", "source_type": "file", "uri": str(clip)}, "gate_id": GATE, "direction": "in",
              "models": MODELS, "allow_internal_evaluation_models": True, "plate_search": "full-frame",
              "output": {"events_path": str(tmp_path / "events.jsonl")}, "health": {"stall_timeout_s": 600}, **overrides}
    (tmp_path / "camera.json").write_text(json.dumps(config), encoding="utf-8")
    (tmp_path / "expected.json").write_text(json.dumps({"sightings": expected}), encoding="utf-8")
    return replay.main(["run", "--config", str(tmp_path / "camera.json"), "--expect", str(tmp_path / "expected.json"),
                        "--out", str(tmp_path / "report.json")])


@pytest.mark.integration
@pytest.mark.skipif(not _ready(), reason="D1 dataset or models not downloaded")
def test_close_up_plate_still_produces_one_sighting(tmp_path: Path) -> None:
    """A close-up where no vehicle is detected: the orphan-plate path must still count the vehicle and read it."""
    _, _, truth = _plate("d1-vehicle_6")
    assert _run(tmp_path, "d1-vehicle_6", [{"plate": truth}]) == 0
    report = json.loads((tmp_path / "report.json").read_text(encoding="utf-8"))
    assert report["comparison"]["plates_matched"] == 1 and report["sightings"][0]["votes"] >= 2


@pytest.mark.integration
@pytest.mark.skipif(not _ready(), reason="D1 dataset or models not downloaded")
def test_vehicle_view_produces_one_sighting(tmp_path: Path) -> None:
    _, _, truth = _plate("d1-vehicle_73")
    assert _run(tmp_path, "d1-vehicle_73", [{"plate": truth}]) == 0
