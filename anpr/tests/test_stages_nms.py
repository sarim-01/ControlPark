"""Class-agnostic suppression: one physical vehicle counts once, whatever labels the detector gives it."""

from __future__ import annotations

from controlpark_anpr.stages import Box, Detection, class_agnostic_nms


def d(x1: float, y1: float, x2: float, y2: float, score: float, label: str) -> Detection:
    return Detection(Box(x1, y1, x2, y2), score, label)


def test_same_object_reported_as_two_classes_is_kept_once() -> None:
    kept = class_agnostic_nms([d(100, 100, 300, 260, 0.6, "bus"), d(104, 98, 296, 262, 0.72, "car")])
    assert [(k.label, k.score) for k in kept] == [("car", 0.72)]


def test_nested_box_is_suppressed_even_at_low_iou() -> None:
    big, small = d(0, 0, 400, 400, 0.9, "bus"), d(150, 150, 250, 250, 0.5, "car")
    assert big.box.iou(small.box) < 0.1 and big.box.overlap_of_smaller(small.box) == 1.0
    assert [k.label for k in class_agnostic_nms([big, small])] == ["bus"]


def test_separate_vehicles_are_both_kept() -> None:
    kept = class_agnostic_nms([d(0, 0, 100, 100, 0.9, "car"), d(200, 0, 300, 100, 0.8, "motorcycle"), d(90, 0, 190, 100, 0.7, "car")])
    assert len(kept) == 3  # side by side, small overlaps only


def test_results_are_ordered_by_score() -> None:
    kept = class_agnostic_nms([d(0, 0, 10, 10, 0.4, "car"), d(500, 500, 600, 600, 0.95, "truck")])
    assert [k.score for k in kept] == [0.95, 0.4]
