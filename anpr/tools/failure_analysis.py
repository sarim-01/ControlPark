"""Per-plate failure analysis and threshold sweep (Phase 2, missions B, C and I).

    uv run python tools/failure_analysis.py --dataset datasets/d1-kaggle-ubaid-pk-plates --allow-internal-evaluation-models

For every ground-truth plate it replays the pipeline and records the **earliest** stage that failed, so the
72% Pakistani plate-detection result can be attributed to a cause instead of being blamed on "domain gap":

    gt-unusable            the audit could not establish the plate text — excluded from rate denominators
    vehicle-missed         no vehicle detection contains the plate (the plate is only found via orphan promotion)
    plate-missed           the plate detector found nothing on this plate, at any score down to --floor
    plate-box-mismatch     the detector did find it, but its box differs so much from the label that the strict
                           IoU>=0.5 metric calls it a miss — a labelling-convention effect, not blindness
    plate-below-threshold  a detection exists below the operating threshold → a thresholding problem, not a blind spot
    plate-not-delivered    detected, but the engine did not hand it to the tracker (association/orphan rule)
    plate-too-small        delivered but below the OCR minimum height
    ocr-empty              OCR returned nothing
    ocr-unparseable        OCR text does not parse as a Pakistani plate → honest "unreadable", no ticket
    ocr-low-confidence     parses but below the acceptance confidence → honest "unreadable"
    ocr-wrong              a plate was published and it is the wrong one  ← the dangerous class
    ok                     the published plate equals the ground truth

With `--sweep` it repeats the last stages over plate-score thresholds and reports the downstream consequences
(correct, wrong, unreadable), because a threshold that finds more plates may also print more wrong tickets.
"""

from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from controlpark_anpr.engine import AnprEngine
from controlpark_anpr.envinfo import ROLES, collect_environment
from controlpark_anpr.evaluation import EvalDataset, GtVehicle, load_dataset, same_object
from controlpark_anpr.metrics import Rate, greedy_match
from controlpark_anpr.models import ANPR_ROOT, resolve_model
from controlpark_anpr.plates import normalize_plate
from controlpark_anpr.runtime import BACKENDS
from controlpark_anpr.stages import Box, Detection, build_plate_detector, build_plate_reader, build_vehicle_detector, crop
from controlpark_anpr.tracking import VotingPolicy

STAGES = ("ok", "ocr-wrong", "ocr-low-confidence", "ocr-unparseable", "ocr-empty", "plate-too-small",
          "plate-not-delivered", "plate-below-threshold", "plate-box-mismatch", "plate-missed", "vehicle-missed", "gt-unusable")
LINK_IOU = 0.3  # identity, not localisation quality — see evaluation.same_object


@dataclass(frozen=True, slots=True)
class Outcome:
    image_id: str
    vehicle_id: str
    stage: str
    truth: str | None
    read: str | None
    published: str | None
    plate_height: int
    plate_area_share: float  # plate area ÷ image area, ×1000
    rows: int | None
    style: str
    conditions: str
    vehicle_found: bool
    best_plate_score: float | None
    best_plate_iou: float | None
    read_confidence: float | None


def plate_of(vehicle: GtVehicle) -> Box:
    assert vehicle.plate.box is not None
    return vehicle.plate.box


def classify(truth: str | None, published: str | None, read: str | None, confidence: float, accept: float) -> str:
    if published is not None:
        return "ok" if truth is not None and published == truth else "ocr-wrong"
    if not read:
        return "ocr-empty"
    if normalize_plate(read) is None:
        return "ocr-unparseable"
    return "ocr-low-confidence"  # parses, but too weak to publish


def analyse(dataset: EvalDataset, *, engine: AnprEngine, floor_detector: Any, reader: Any, vehicles_detector: Any,
            plate_threshold: float, accept: float, min_plate_height: int) -> list[Outcome]:
    outcomes: list[Outcome] = []
    for image in dataset.images:
        frame = cv2.imread(str(image.path), cv2.IMREAD_COLOR)
        if frame is None:
            raise FileNotFoundError(image.path)
        truths = [v for v in image.vehicles if v.plate.box is not None]
        if not truths:
            continue
        result = engine.process(frame)
        detected_vehicles = vehicles_detector.detect(frame)
        floor_plates = floor_detector.detect(frame)  # everything the detector can see, however weak
        delivered = [(o, o.plate_box) for o in result.observations if o.plate_box is not None]

        for vehicle in truths:
            gt = plate_of(vehicle)
            truth = vehicle.plate.text_normalized
            inside = any(v.box.x1 <= (gt.x1 + gt.x2) / 2 <= v.box.x2 and v.box.y1 <= (gt.y1 + gt.y2) / 2 <= v.box.y2 for v in detected_vehicles)
            weak = max(floor_plates, key=lambda d: d.box.iou(gt), default=None)
            weak_iou = weak.box.iou(gt) if weak else 0.0
            hit = sorted(((o, box) for o, box in delivered if same_object(gt, box, LINK_IOU)), key=lambda ob: -gt.iou(ob[1]))
            observation, delivered_box = (hit[0] if hit else (None, None))
            read, confidence, published = None, 0.0, None
            if observation is not None:
                read = observation.plate_text
                confidence = observation.plate_confidence
                if read and confidence >= accept:
                    published = normalize_plate(read)

            if truth is None:
                stage = "gt-unusable"
            elif observation is not None:
                stage = classify(truth, published, read, confidence, accept)
                if stage == "ocr-empty" and delivered_box is not None and delivered_box.height < min_plate_height:
                    stage = "plate-too-small"
            elif weak is None or not same_object(gt, weak.box, LINK_IOU):
                stage = "plate-missed" if inside else "vehicle-missed"
            elif weak_iou < 0.5:
                stage = "plate-box-mismatch"
            elif weak.score < plate_threshold:
                stage = "plate-below-threshold"
            else:
                stage = "plate-not-delivered"
            outcomes.append(Outcome(
                image_id=image.image_id, vehicle_id=vehicle.vehicle_id, stage=stage, truth=truth, read=read,
                published=published, plate_height=int(gt.height),
                plate_area_share=round(1000 * gt.area / (image.width * image.height), 3),
                rows=vehicle.plate.rows, style=vehicle.plate.style,
                conditions="|".join(sorted(vehicle.plate.conditions)),
                vehicle_found=inside, best_plate_score=round(weak.score, 3) if weak else None,
                best_plate_iou=round(weak_iou, 3), read_confidence=round(confidence, 3) if observation else None))
    return outcomes


def wrong_read_kind(truth: str, published: str) -> str:
    a, b = truth.replace("-", ""), published.replace("-", "")
    if len(a) != len(b):
        return "length-mismatch"
    diffs = [(x, y) for x, y in zip(a, b, strict=True) if x != y]
    return f"{len(diffs)}-character-substitution" if diffs else "separator-only"


def matrix(outcomes: list[Outcome]) -> dict[str, Any]:
    scored = [o for o in outcomes if o.stage != "gt-unusable"]
    counts = Counter(o.stage for o in outcomes)
    n = len(scored)
    rows = []
    for stage in STAGES:
        if not counts[stage]:
            continue
        k = counts[stage]
        rate = Rate(k, n) if stage != "gt-unusable" else Rate(k, len(outcomes))
        rows.append({"stage": stage, "count": k, "share": rate.as_dict()})
    wrong = [o for o in outcomes if o.stage == "ocr-wrong" and o.truth and o.published]
    return {
        "denominator": n,
        "excluded_gt_unusable": counts["gt-unusable"],
        "rows": rows,
        "wrong_read_kinds": dict(Counter(wrong_read_kind(o.truth, o.published) for o in wrong)),  # type: ignore[arg-type]
        "by_plate_height": {band: dict(Counter(o.stage for o in scored if band == height_band(o.plate_height)))
                            for band in sorted({height_band(o.plate_height) for o in scored})},
        "by_rows": {f"rows={r}": dict(Counter(o.stage for o in scored if o.rows == r)) for r in sorted({o.rows for o in scored if o.rows})},
        "by_style": {s: dict(Counter(o.stage for o in scored if o.style == s)) for s in sorted({o.style for o in scored})},
        "vehicle_found_share": Rate(sum(o.vehicle_found for o in scored), n).as_dict(),
    }


def height_band(height: int) -> str:
    for limit, name in ((32, "h<32px"), (64, "32-63px"), (128, "64-127px"), (256, "128-255px")):
        if height < limit:
            return name
    return "h>=256px"


def sweep(dataset: EvalDataset, *, vehicles_detector: Any, floor_detector: Any, reader: Any, thresholds: list[float],
          accept: float, orphan_min: float) -> list[dict[str, Any]]:
    """Downstream consequences of the plate-score threshold: correct vs wrong vs honestly unreadable."""
    cache: dict[tuple[str, int, int, int, int], tuple[str, float]] = {}
    per_image: list[tuple[Any, list[Detection], list[Detection], list[GtVehicle], np.ndarray]] = []
    for image in dataset.images:
        frame = cv2.imread(str(image.path), cv2.IMREAD_COLOR)
        truths = [v for v in image.vehicles if v.plate.box is not None and v.plate.text_normalized]
        if not truths or frame is None:
            continue
        per_image.append((image, floor_detector.detect(frame), vehicles_detector.detect(frame), truths, frame))

    results = []
    for threshold in thresholds:
        correct = wrong = unreadable = published_total = 0
        for image, plates, vehicle_boxes, truths, frame in per_image:
            kept = [p for p in plates if p.score >= threshold]
            matches = dict(greedy_match([plate_of(v) for v in truths], [p.box for p in kept]))
            for ti, vehicle in enumerate(truths):
                if ti not in matches:
                    unreadable += 1
                    continue
                detection = kept[matches[ti]]
                box = detection.box
                centre = ((box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2)
                owned = any(v.box.x1 <= centre[0] <= v.box.x2 and v.box.y1 <= centre[1] <= v.box.y2 for v in vehicle_boxes)
                if not owned and detection.score < orphan_min:  # only confident orphans are promoted
                    unreadable += 1
                    continue
                key = (image.image_id, int(box.x1), int(box.y1), int(box.x2), int(box.y2))
                if key not in cache:
                    reading = reader.read([np.ascontiguousarray(crop(frame, box))])[0]
                    cache[key] = (reading.text, reading.confidence)
                text, confidence = cache[key]
                normalized = normalize_plate(text) if text else None
                if normalized is None or confidence < accept:
                    unreadable += 1
                    continue
                published_total += 1
                if normalized == vehicle.plate.text_normalized:
                    correct += 1
                else:
                    wrong += 1
        total = correct + wrong + unreadable
        results.append({"plate_threshold": threshold, "correct": Rate(correct, total).as_dict(),
                        "wrong": Rate(wrong, total).as_dict(), "unreadable": Rate(unreadable, total).as_dict(),
                        "published": published_total,
                        "precision_of_published": Rate(correct, published_total).as_dict()})
        print(f"threshold {threshold:.2f}: correct {correct}/{total}  wrong {wrong}  unreadable {unreadable}")
    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--vehicle-model", default="yolox-tiny-coco")
    parser.add_argument("--plate-model", default="yolo-v9-t-384-plate")
    parser.add_argument("--ocr-model", default="cct-s-v2-global-ocr")
    parser.add_argument("--backend", choices=BACKENDS, default="onnxruntime")
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--plate-threshold", type=float, default=0.25)
    parser.add_argument("--orphan-min-score", type=float, default=0.5)
    parser.add_argument("--floor", type=float, default=0.05, help="lowest plate score considered 'the detector saw something'")
    parser.add_argument("--min-plate-height", type=int, default=8)
    parser.add_argument("--allow-internal-evaluation-models", action="store_true")
    parser.add_argument("--sweep", nargs="*", type=float, default=None, help="plate thresholds to sweep (default: none)")
    parser.add_argument("--role", choices=ROLES, default="dev-laptop")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args(argv)

    allow = args.allow_internal_evaluation_models
    dataset = load_dataset(args.dataset)
    vehicle_spec = resolve_model(args.vehicle_model, allow_internal_evaluation=allow)
    plate_spec = resolve_model(args.plate_model, allow_internal_evaluation=allow)
    ocr_spec = resolve_model(args.ocr_model, allow_internal_evaluation=allow)
    vehicles = build_vehicle_detector(vehicle_spec, args.backend, threads=args.threads)
    plates = build_plate_detector(plate_spec, args.backend, score_threshold=args.plate_threshold, threads=args.threads)
    floor = build_plate_detector(plate_spec, args.backend, score_threshold=args.floor, threads=args.threads)
    reader = build_plate_reader(ocr_spec, args.backend, threads=args.threads)
    engine = AnprEngine(vehicles, plates, reader, plate_search="full-frame", orphan_min_score=args.orphan_min_score,
                        min_plate_height_px=args.min_plate_height)
    accept = VotingPolicy().min_confidence

    outcomes = analyse(dataset, engine=engine, floor_detector=floor, reader=reader, vehicles_detector=vehicles,
                       plate_threshold=args.plate_threshold, accept=accept, min_plate_height=args.min_plate_height)
    report: dict[str, Any] = {
        "report": "controlpark.anpr-failure-analysis/1",
        "created_utc": datetime.now(UTC).isoformat(timespec="seconds"),
        "dataset": {"id": dataset.id, "images": len(dataset.images), "notes": dataset.notes},
        "configuration": {"vehicle": args.vehicle_model, "plate": args.plate_model, "ocr": args.ocr_model,
                          "backend": args.backend, "plate_search": "full-frame", "plate_threshold": args.plate_threshold,
                          "orphan_min_score": args.orphan_min_score, "accept_confidence": accept,
                          "min_plate_height_px": args.min_plate_height, "detector_floor": args.floor},
        "environment": collect_environment(args.role),
        "matrix": matrix(outcomes),
        "outcomes": [asdict(o) for o in outcomes],
    }
    for row in report["matrix"]["rows"]:
        print(f"{row['stage']:22s} {row['count']:4d}  {row['share']['rate']}")
    print(f"wrong-read kinds: {report['matrix']['wrong_read_kinds']}")

    if args.sweep is not None:
        thresholds = args.sweep or [0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.7]
        report["threshold_sweep"] = sweep(dataset, vehicles_detector=vehicles, floor_detector=floor, reader=reader,
                                          thresholds=thresholds, accept=accept, orphan_min=args.orphan_min_score)

    out = args.out or ANPR_ROOT / "reports" / f"failure-analysis-{dataset.id}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=1, default=str), encoding="utf-8")
    print(f"report: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
