"""tools/replay.py: sighting comparison, synthetic approach clips, and the CLI contract."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import cv2
import numpy as np

from controlpark_anpr.models import ANPR_ROOT

_spec = importlib.util.spec_from_file_location("replay_tool", ANPR_ROOT / "tools" / "replay.py")
assert _spec and _spec.loader
replay = importlib.util.module_from_spec(_spec)
sys.modules["replay_tool"] = replay
_spec.loader.exec_module(replay)


def test_compare_is_a_multiset_match_with_vehicle_count() -> None:
    result = replay.compare(["LEA-1234", "LEA-1234", None], ["LEA-1234", "MNA-99", None])
    assert result["plates_matched"] == 1 and result["plates_missing"] == ["LEA-1234"] and result["plates_unexpected"] == ["MNA-99"]
    assert result["count_matches"] is True and result["unread_sightings"] == 1
    assert replay.compare(["LEA-1234"], [])["count_matches"] is False


def test_synth_clip_closes_in_on_the_plate(tmp_path: Path) -> None:
    photo = np.full((600, 800, 3), 200, np.uint8)
    photo[400:440, 500:600] = 0  # the "plate"
    out = replay.synth_clip(photo, (500, 400, 100, 40), tmp_path / "clip.avi", frames=10, size=(640, 360))
    capture = cv2.VideoCapture(str(out))
    frames = []
    while True:
        ok, frame = capture.read()
        if not ok:
            break
        frames.append(frame)
    capture.release()
    assert len(frames) == 10 and frames[0].shape == (360, 640, 3)
    dark = [int((f < 60).all(axis=2).sum()) for f in frames]
    assert dark[-1] > dark[0] * 2  # the plate occupies more of the frame at the end


def test_run_rejects_non_file_sources(tmp_path: Path) -> None:
    config = {"camera": {"source_id": "c", "source_type": "rtsp", "uri": "rtsp://127.0.0.1/x"}, "gate_id": "01920000-0000-7000-8000-00000000000d",
              "direction": "in", "models": {"vehicle": "yolox-nano-coco", "plate": "yolo-v9-t-384-plate", "ocr": "cct-s-v2-global-ocr"},
              "output": {"events_path": "x.jsonl"}}
    (tmp_path / "camera.json").write_text(json.dumps(config), encoding="utf-8")
    (tmp_path / "expected.json").write_text(json.dumps({"sightings": []}), encoding="utf-8")
    assert replay.main(["run", "--config", str(tmp_path / "camera.json"), "--expect", str(tmp_path / "expected.json")]) == 2
