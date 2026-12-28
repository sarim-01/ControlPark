"""Metric definitions on a hand-built manifest with known answers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from controlpark_anpr.evaluation import (
    EvalDataset,
    edit_script,
    load_dataset,
    plate_height_band,
    score_end_to_end,
    score_ocr,
    score_plates,
    score_vehicles,
)
from controlpark_anpr.stages import Box, Detection
from controlpark_anpr.tracking import VehicleObservation


def _vehicle(vid: str, bbox: list[int] | None, vtype: str, plate: dict[str, Any]) -> dict[str, Any]:
    return {"vehicle_id": vid, "type": vtype, "bbox": bbox, "viewpoint": "rear", "plate": plate}


def _plate(bbox: list[int], text: str | None = None, readable: str = "unknown") -> dict[str, Any]:
    return {"status": "visible", "bbox": bbox, "text_raw": text, "text_normalized": text, "human_readable": readable, "rows": 1, "style": "unknown"}


CAPTURE = {"date": None, "camera_type": "unknown", "lighting": "unknown", "location_type": "unknown"}


@pytest.fixture
def dataset(tmp_path: Path) -> EvalDataset:
    images = [
        {  # two labelled cars (one readable, one with a plate hidden), one parent-class ignore region
            "image_id": "a", "file": "a.jpg", "sha256": "0" * 64, "width": 1000, "height": 800, "capture": CAPTURE,
            "vehicles": [
                _vehicle("v1", [100, 100, 300, 200], "car", _plate([200, 260, 80, 20], "MNA-1234", "yes")),
                _vehicle("v2", [500, 100, 300, 200], "truck", {"status": "hidden", "human_readable": "no"}),
                _vehicle("v3", None, "unknown", _plate([900, 700, 60, 40])),  # plate of an unboxed vehicle
            ],
            "ignore_regions": [{"bbox": [0, 500, 200, 200], "label": "Land vehicle"}],
            "label_quality": "source-provided",
        },
        {  # a van (outside the COCO vocabulary) with an unknown plate status
            "image_id": "b", "file": "b.jpg", "sha256": "1" * 64, "width": 640, "height": 480, "capture": CAPTURE,
            "vehicles": [_vehicle("v1", [10, 10, 200, 200], "van", {"status": "unknown"})],
            "label_quality": "source-provided",
        },
        {"image_id": "c", "file": "c.jpg", "sha256": "2" * 64, "width": 64, "height": 64, "capture": CAPTURE, "vehicles": [], "label_quality": "unlabelled"},
    ]
    manifest = {
        "schema": "controlpark.eval-manifest/1",
        "dataset": {"id": "fixture", "name": "fixture", "source": {"kind": "test-fixture"}, "license": {"id": "LicenseRef-Test", "status": "internal-only"}},
        "images": images,
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return load_dataset(tmp_path, verify_files=False)


def det(x1: float, y1: float, x2: float, y2: float, label: str = "car", score: float = 0.9) -> Detection:
    return Detection(Box(x1, y1, x2, y2), score, label)


def test_load_dataset_skips_unlabelled_images(dataset: EvalDataset) -> None:
    assert [i.image_id for i in dataset.images] == ["a", "b"] and dataset.unlabelled_images == 1
    assert dataset.has_plate_text and dataset.images[0].ignore == (Box(0, 500, 200, 700),)


def test_load_dataset_rejects_invalid_manifest(tmp_path: Path) -> None:
    (tmp_path / "manifest.json").write_text(json.dumps({"schema": "nope"}), encoding="utf-8")
    with pytest.raises(ValueError, match="invalid manifest"):
        load_dataset(tmp_path)


def test_vehicle_metrics(dataset: EvalDataset) -> None:
    predictions = {
        "a": [det(100, 100, 400, 300), det(505, 100, 800, 300, "bus"), det(0, 500, 200, 700), det(700, 600, 750, 650)],
        "b": [det(10, 10, 210, 210, "car"), det(12, 12, 208, 208, "truck")],  # the duplicate counts as a false detection
    }
    result = score_vehicles(dataset, predictions)
    assert result["M1a_presence_recall"]["k"] == 3 and result["M1a_presence_recall"]["n"] == 3
    # 6 predictions − 1 inside the ignore region = 5; 3 matched
    assert (result["M1b_presence_precision"]["k"], result["M1b_presence_precision"]["n"]) == (3, 5)
    assert result["excluded"]["predictions_in_ignore_regions"] == 1
    assert result["excluded"]["gt_vehicles_without_box"] == 1
    # type: car→car correct, truck→bus wrong; the van is outside the COCO vocabulary and not scored
    assert (result["M1c_type_accuracy"]["k"], result["M1c_type_accuracy"]["n"]) == (1, 2)
    assert result["excluded"]["matched_gt_type_outside_detector_vocabulary"] == 1
    assert result["type_confusion"] == {"car->car": 1, "truck->bus": 1, "van->car": 1}
    assert result["M1a_by_type"]["van"]["insufficient_n"] is True


def test_missed_vehicles_lower_recall(dataset: EvalDataset) -> None:
    result = score_vehicles(dataset, {"a": [det(100, 100, 400, 300)]})
    assert (result["M1a_presence_recall"]["k"], result["M1a_presence_recall"]["n"]) == (1, 3)
    assert result["M1a_by_type"]["truck"]["k"] == 0


def test_plate_metrics_by_scope(dataset: EvalDataset) -> None:
    predictions = {"a": [det(200, 260, 280, 280, "plate"), det(900, 700, 960, 740, "plate"), det(10, 10, 30, 20, "plate")]}
    everything = score_plates(dataset, predictions, scope="all-visible")
    assert (everything["M2a_plate_recall"]["k"], everything["M2a_plate_recall"]["n"]) == (2, 2)
    assert (everything["M2b_plate_precision"]["k"], everything["M2b_plate_precision"]["n"]) == (2, 3)
    labelled = score_plates(dataset, predictions, scope="gt-vehicles")
    # the unboxed vehicle's plate is out of scope: not in recall, and hitting it is not a false detection
    assert (labelled["M2a_plate_recall"]["k"], labelled["M2a_plate_recall"]["n"]) == (1, 1)
    assert (labelled["M2b_plate_precision"]["k"], labelled["M2b_plate_precision"]["n"]) == (1, 2)
    assert everything["M2a_by_plate_height"] == {"16-31px": {"k": 1, "n": 1, "rate": 1.0, "wilson95": [0.2065, 1.0], "insufficient_n": True},
                                                 "32-63px": {"k": 1, "n": 1, "rate": 1.0, "wilson95": [0.2065, 1.0], "insufficient_n": True}}
    assert everything["excluded"]["plate_status_counts"] == {"hidden": 1, "unknown": 1, "visible": 2}


def test_plate_height_bands() -> None:
    assert [plate_height_band(h) for h in (3, 15.9, 16, 31, 32, 63, 64, 400)] == ["h<16px", "h<16px", "16-31px", "16-31px", "32-63px", "32-63px", "h>=64px", "h>=64px"]


def test_edit_script_reports_substitutions() -> None:
    assert edit_script("MNA1234", "MNA1234") == (0, [])
    assert edit_script("MNA1234", "MNAI234") == (1, [("1", "I")])
    assert edit_script("MNA1234", "MN1234")[0] == 1
    assert edit_script("", "AB") == (2, [])


def test_ocr_metrics_on_ground_truth_crops(dataset: EvalDataset) -> None:
    perfect = score_ocr(dataset, {("a", "v1"): "MNA 1234"})
    assert perfect["M3a_exact_normalized"]["k"] == 1 and perfect["M3c_cer"]["cer"] == 0.0
    wrong = score_ocr(dataset, {("a", "v1"): "MNA1284"})
    assert wrong["M3a_exact_normalized"]["k"] == 0 and wrong["M3d_confusions_top20"] == {"3->8": 1}
    assert wrong["M3c_cer"] == {"edits": 1, "chars": 7, "cer": round(1 / 7, 4)}
    assert score_ocr(dataset, {})["M3a_exact_normalized"]["n"] == 1  # a missing reading is a failure, not skipped


def _obs(box: Box, text: str | None, confidence: float) -> VehicleObservation:
    return VehicleObservation(box, "car", 0.9, plate_text=text, plate_confidence=confidence)


def test_end_to_end_read_hallucination_and_unreadable(dataset: EvalDataset) -> None:
    car, truck = Box(100, 100, 400, 300), Box(500, 100, 800, 300)
    good = score_end_to_end(dataset, {"a": [_obs(car, "MNA1234", 0.9), _obs(truck, None, 0.0)]}, accept_confidence=0.5)
    assert good["M4_end_to_end_read_rate"]["k"] == 1 and good["M5a_hallucination_rate"]["k"] == 0
    assert (good["M5b_counted_but_unreadable"]["k"], good["M5b_counted_but_unreadable"]["n"]) == (1, 3)  # truck counted, no plate
    invented = score_end_to_end(dataset, {"a": [_obs(car, "MNA1284", 0.9), _obs(truck, "LEA 999", 0.9)]}, accept_confidence=0.5)
    assert invented["M4_end_to_end_read_rate"]["k"] == 0 and invented["M5a_hallucination_rate"]["k"] == 1
    assert invented["wrong_reads"] == [{"image_id": "a", "vehicle_id": "v1", "truth": "MNA-1234", "read": "MNA-1284"}]
    timid = score_end_to_end(dataset, {"a": [_obs(car, "MNA1234", 0.4)]}, accept_confidence=0.5)
    assert timid["M4_end_to_end_read_rate"]["k"] == 0  # below the acceptance confidence nothing is published


def test_precision_follows_label_coverage(dataset: EvalDataset) -> None:
    import dataclasses

    predictions = {"a": [det(200, 260, 280, 280, "plate"), det(10, 10, 30, 20, "plate")]}
    partial = score_plates(dataclasses.replace(dataset, plate_coverage="partial"), predictions)
    assert partial["M2b_plate_precision"]["lower_bound"] is True and partial["M2b_plate_precision"]["k"] == 1
    assert "lower_bound" not in score_plates(dataset, predictions)["M2b_plate_precision"]
    unlabelled = score_vehicles(dataclasses.replace(dataset, vehicle_coverage="none"), {"a": [det(100, 100, 400, 300)]})
    assert "not_available" in unlabelled["M1b_presence_precision"]


def test_label_coverage_is_read_from_the_manifest(tmp_path: Path) -> None:
    manifest = {
        "schema": "controlpark.eval-manifest/1",
        "dataset": {"id": "cov", "name": "cov", "source": {"kind": "test-fixture"}, "license": {"id": "LicenseRef-Test", "status": "internal-only"},
                    "label_coverage": {"vehicles": "none", "plates": "partial"}},
        "images": [],
    }
    (tmp_path / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    loaded = load_dataset(tmp_path)
    assert (loaded.vehicle_coverage, loaded.plate_coverage) == ("none", "partial")


def test_plate_only_vehicles_are_linked_through_the_located_plate(dataset: EvalDataset) -> None:
    import dataclasses

    from controlpark_anpr.evaluation import GtPlate, GtVehicle

    plate_only = GtVehicle("p1", None, "unknown", GtPlate("visible", Box(50, 50, 150, 80), "LEA 1234", "LEA-1234", "yes"))
    image = dataclasses.replace(dataset.images[1], vehicles=(plate_only,))
    data = dataclasses.replace(dataset, images=(image,))
    seen = VehicleObservation(Box(0, 0, 300, 300), "car", 0.9, plate_text="LEA1234", plate_confidence=0.9, plate_box=Box(52, 50, 150, 82))
    result = score_end_to_end(data, {"b": [seen]}, accept_confidence=0.5)
    assert result["M4_end_to_end_read_rate"]["k"] == 1 and result["M4_linked_by"] == {"plate_box": 1}
    assert result["M5b_counted_but_unreadable"]["n"] == 0  # needs vehicle boxes
    elsewhere = dataclasses.replace(seen, plate_box=Box(200, 200, 260, 230))
    assert score_end_to_end(data, {"b": [elsewhere]}, accept_confidence=0.5)["M4_end_to_end_read_rate"]["k"] == 0


def test_ocr_acceptance_and_subsets(dataset: EvalDataset) -> None:
    from controlpark_anpr.evaluation import subset

    key = ("a", "v1")
    confident_wrong = score_ocr(dataset, {key: "MNA1284"}, confidences={key: 0.9}, accept_confidence=0.5)
    assert (confident_wrong["accepted_share"]["k"], confident_wrong["accepted_precision"]["k"]) == (1, 0)
    timid = score_ocr(dataset, {key: "MNA1234"}, confidences={key: 0.3}, accept_confidence=0.5)
    assert timid["accepted_share"]["k"] == 0 and timid["accepted_precision"]["n"] == 0
    only_trucks = subset(dataset, lambda v: v.type == "truck")
    assert [len(i.vehicles) for i in only_trucks.images] == [1, 0]
    assert score_ocr(only_trucks, {key: "MNA1234"})["M3a_exact_normalized"]["n"] == 0


def test_identity_linking_tolerates_a_different_box_convention(dataset: EvalDataset) -> None:
    """A label drawn around the plate frame and a detector box on the characters are the same plate."""
    import dataclasses

    from controlpark_anpr.evaluation import GtPlate, GtVehicle, same_object

    generous, tight = Box(100, 100, 200, 140), Box(112, 108, 188, 132)  # IoU ≈ 0.46
    assert generous.iou(tight) < 0.5 and same_object(generous, tight, 0.3)
    assert not same_object(generous, Box(400, 400, 460, 430), 0.3)
    plate_only = GtVehicle("p1", None, "unknown", GtPlate("visible", generous, "LEA 1234", "LEA-1234", "yes"))
    image = dataclasses.replace(dataset.images[1], vehicles=(plate_only,))
    data = dataclasses.replace(dataset, images=(image,))
    seen = VehicleObservation(Box(0, 0, 300, 300), "car", 0.9, plate_text="LEA1234", plate_confidence=0.9, plate_box=tight)
    assert score_end_to_end(data, {"b": [seen]}, accept_confidence=0.5)["M4_end_to_end_read_rate"]["k"] == 1
