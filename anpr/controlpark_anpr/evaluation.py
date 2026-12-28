"""Scoring against evaluation manifests.

Prediction and scoring are separate: a benchmark runs the models and hands the outputs to these pure
functions, so the metric definitions are tested without models.

- M1a/M1b/M1c  vehicle presence recall, precision, type accuracy
- M2a/M2b      plate detection recall, precision (scope: every visible plate, or plates of labelled vehicles)
- M3a–M3d      OCR on ground-truth plate crops (needs `text_normalized`)
- M4, M5a/M5b  end-to-end read rate, hallucination, counted-but-unreadable (needs `human_readable`)

Items labelled unknown/null are excluded from denominators and counted separately, never guessed. Detections
inside an image's `ignore_regions` are excluded from precision only. Precision depends on label coverage
(`dataset.label_coverage`): exact when labels are exhaustive, a lower bound when partial, unavailable when none.
"""

from __future__ import annotations

import dataclasses
import json
from collections import Counter
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from controlpark_anpr.manifest import validate_manifest
from controlpark_anpr.metrics import Rate, greedy_match
from controlpark_anpr.plates import normalize_plate
from controlpark_anpr.stages import VEHICLE_TYPES, Box, Detection
from controlpark_anpr.tracking import VehicleObservation

MIN_CATEGORY_N = 10  # smaller categories are shown but flagged
Coverage = Literal["exhaustive", "partial", "none"]


@dataclass(frozen=True, slots=True)
class GtPlate:
    status: str  # visible | missing | hidden | unknown
    box: Box | None
    text_raw: str | None
    text_normalized: str | None
    human_readable: str  # yes | partial | no | unknown
    rows: int | None = None
    style: str = "unknown"
    conditions: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class GtVehicle:
    vehicle_id: str
    box: Box | None
    type: str
    plate: GtPlate


@dataclass(frozen=True, slots=True)
class EvalImage:
    image_id: str
    path: Path
    width: int
    height: int
    vehicles: tuple[GtVehicle, ...]
    ignore: tuple[Box, ...]


@dataclass(frozen=True, slots=True)
class EvalDataset:
    id: str
    name: str
    license: str
    notes: str
    images: tuple[EvalImage, ...]
    unlabelled_images: int
    vehicle_coverage: Coverage = "exhaustive"
    plate_coverage: Coverage = "exhaustive"

    @property
    def has_plate_text(self) -> bool:
        return any(v.plate.text_normalized for i in self.images for v in i.vehicles)


def _box(bbox: list[int] | None) -> Box | None:
    return Box.from_xywh(bbox) if bbox else None


def load_dataset(dataset_dir: Path, *, verify_files: bool = True) -> EvalDataset:
    """Loads and validates `manifest.json`; images marked `unlabelled` are skipped and counted."""
    manifest = json.loads((dataset_dir / "manifest.json").read_text(encoding="utf-8"))
    errors = validate_manifest(manifest, dataset_dir if verify_files else None)
    if errors:
        raise ValueError(f"{dataset_dir}: invalid manifest: " + "; ".join(errors[:5]))
    images = []
    for item in manifest["images"]:
        if item["label_quality"] == "unlabelled":
            continue
        vehicles = tuple(
            GtVehicle(
                vehicle_id=v["vehicle_id"],
                box=_box(v.get("bbox")),
                type=v["type"],
                plate=GtPlate(
                    status=v["plate"]["status"],
                    box=_box(v["plate"].get("bbox")),
                    text_raw=v["plate"].get("text_raw"),
                    text_normalized=v["plate"].get("text_normalized"),
                    human_readable=v["plate"].get("human_readable", "unknown"),
                    rows=v["plate"].get("rows"),
                    style=v["plate"].get("style", "unknown"),
                    conditions=tuple(v["plate"].get("conditions", ())),
                ),
            )
            for v in item["vehicles"]
        )
        ignore = tuple(Box.from_xywh(r["bbox"]) for r in item.get("ignore_regions", []))
        images.append(EvalImage(item["image_id"], dataset_dir / item["file"], item["width"], item["height"], vehicles, ignore))
    info = manifest["dataset"]
    coverage = info.get("label_coverage", {})
    return EvalDataset(
        id=info["id"],
        name=info["name"],
        license=info["license"]["id"],
        notes=info.get("notes", ""),
        images=tuple(images),
        unlabelled_images=len(manifest["images"]) - len(images),
        vehicle_coverage=coverage.get("vehicles", "exhaustive"),
        plate_coverage=coverage.get("plates", "exhaustive"),
    )


def _rate(k: int, n: int) -> dict[str, object]:
    return {**Rate(k, n).as_dict(), "insufficient_n": n < MIN_CATEGORY_N}


def _precision(k: int, n: int, coverage: Coverage) -> dict[str, object]:
    if coverage == "none":
        return {"not_available": "labels do not cover these objects"}
    rate = _rate(k, n)
    return {**rate, "lower_bound": True} if coverage == "partial" else rate


def _categories(counts: Mapping[str, list[int]]) -> dict[str, dict[str, object]]:
    return {name: _rate(k, n) for name, (k, n) in sorted(counts.items())}


def _in_ignore(box: Box, regions: Sequence[Box], iou_threshold: float) -> bool:
    return any(box.iou(r) >= iou_threshold for r in regions)


# -- M1 --------------------------------------------------------------------------------------------------


def score_vehicles(dataset: EvalDataset, predictions: Mapping[str, Sequence[Detection]], *, iou_threshold: float = 0.5) -> dict[str, Any]:
    matched = gt_total = predicted = ignored = 0
    per_type: dict[str, list[int]] = {}
    confusion: Counter[str] = Counter()
    type_correct = type_scored = type_unknown = 0
    unboxed = 0
    for image in dataset.images:
        truth = [v for v in image.vehicles if v.box is not None]
        unboxed += len(image.vehicles) - len(truth)
        preds = list(predictions.get(image.image_id, ()))
        pairs = greedy_match([v.box for v in truth if v.box], [p.box for p in preds], iou_threshold)
        matched_preds = {pi for _, pi in pairs}
        extra_ignored = sum(1 for pi, p in enumerate(preds) if pi not in matched_preds and _in_ignore(p.box, image.ignore, iou_threshold))
        matched += len(pairs)
        gt_total += len(truth)
        predicted += len(preds)
        ignored += extra_ignored
        found = {ti for ti, _ in pairs}
        for ti, vehicle in enumerate(truth):
            per_type.setdefault(vehicle.type, [0, 0])[1] += 1
            per_type[vehicle.type][0] += ti in found
        for ti, pi in pairs:
            gt_type, label = truth[ti].type, preds[pi].label
            confusion[f"{gt_type}->{label}"] += 1
            if gt_type == "unknown":
                type_unknown += 1
            elif gt_type in VEHICLE_TYPES:
                type_scored += 1
                type_correct += gt_type == label
    return {
        "M1a_presence_recall": _rate(matched, gt_total),
        "M1a_by_type": _categories(per_type),
        "M1b_presence_precision": _precision(matched, predicted - ignored, dataset.vehicle_coverage),
        "M1c_type_accuracy": _rate(type_correct, type_scored),
        "type_confusion": dict(sorted(confusion.items())),
        "excluded": {
            "gt_vehicles_without_box": unboxed,
            "predictions_in_ignore_regions": ignored,
            "matched_with_unknown_gt_type": type_unknown,
            "matched_gt_type_outside_detector_vocabulary": sum(
                n for key, n in confusion.items() if key.split("->")[0] not in VEHICLE_TYPES and not key.startswith("unknown->")
            ),
        },
        "predictions": predicted,
    }


# -- M2 --------------------------------------------------------------------------------------------------

PLATE_HEIGHT_BANDS = ((0, 16, "h<16px"), (16, 32, "16-31px"), (32, 64, "32-63px"), (64, 1 << 30, "h>=64px"))


def plate_height_band(height: float) -> str:
    for low, high, name in PLATE_HEIGHT_BANDS:
        if low <= height < high:
            return name
    raise ValueError(height)


PlateScope = Literal["all-visible", "gt-vehicles"]


def score_plates(dataset: EvalDataset, predictions: Mapping[str, Sequence[Detection]], *, scope: PlateScope = "all-visible",
                 iou_threshold: float = 0.5) -> dict[str, Any]:
    """`all-visible`: every visible plate box. `gt-vehicles`: only plates of vehicles with a box (plates whose
    vehicle is unlabelled are out of scope; detections on them are ignored, not false)."""
    matched = gt_total = predicted = ignored = 0
    by_height: dict[str, list[int]] = {}
    status_counts: Counter[str] = Counter()
    for image in dataset.images:
        in_scope: list[Box] = []
        out_of_scope: list[Box] = []
        for v in image.vehicles:
            status_counts[v.plate.status] += 1
            if v.plate.status != "visible" or v.plate.box is None:
                continue
            (in_scope if scope == "all-visible" or v.box is not None else out_of_scope).append(v.plate.box)
        preds = list(predictions.get(image.image_id, ()))
        pairs = greedy_match(in_scope, [p.box for p in preds], iou_threshold)
        used = {pi for _, pi in pairs}
        extra_ignored = sum(1 for pi, p in enumerate(preds) if pi not in used and _in_ignore(p.box, out_of_scope, iou_threshold))
        matched += len(pairs)
        gt_total += len(in_scope)
        predicted += len(preds)
        ignored += extra_ignored
        found = {ti for ti, _ in pairs}
        for ti, box in enumerate(in_scope):
            band = by_height.setdefault(plate_height_band(box.height), [0, 0])
            band[1] += 1
            band[0] += ti in found
    return {
        "scope": scope,
        "M2a_plate_recall": _rate(matched, gt_total),
        "M2a_by_plate_height": _categories(by_height),
        "M2b_plate_precision": _precision(matched, predicted - ignored, dataset.plate_coverage),
        "excluded": {"plate_status_counts": dict(sorted(status_counts.items())), "predictions_on_out_of_scope_plates": ignored},
        "predictions": predicted,
    }


# -- M3 --------------------------------------------------------------------------------------------------


def _alnum(text: str) -> str:
    return "".join(ch for ch in text.upper() if ch.isascii() and ch.isalnum())


def edit_script(truth: str, predicted: str) -> tuple[int, list[tuple[str, str]]]:
    """Levenshtein distance and the substitutions (truth_char, predicted_char) of one optimal alignment."""
    rows, cols = len(truth) + 1, len(predicted) + 1
    dist = [[0] * cols for _ in range(rows)]
    for i in range(rows):
        dist[i][0] = i
    for j in range(cols):
        dist[0][j] = j
    for i in range(1, rows):
        for j in range(1, cols):
            cost = truth[i - 1] != predicted[j - 1]
            dist[i][j] = min(dist[i - 1][j] + 1, dist[i][j - 1] + 1, dist[i - 1][j - 1] + cost)
    subs: list[tuple[str, str]] = []
    i, j = len(truth), len(predicted)
    while i > 0 and j > 0:
        if dist[i][j] == dist[i - 1][j - 1] + (truth[i - 1] != predicted[j - 1]):
            if truth[i - 1] != predicted[j - 1]:
                subs.append((truth[i - 1], predicted[j - 1]))
            i, j = i - 1, j - 1
        elif dist[i][j] == dist[i - 1][j] + 1:
            i -= 1
        else:
            j -= 1
    return dist[-1][-1], subs[::-1]


def subset(dataset: EvalDataset, keep: Callable[[GtVehicle], bool]) -> EvalDataset:
    """The same images with only the vehicles `keep` accepts (for per-category results)."""
    images = tuple(dataclasses.replace(i, vehicles=tuple(v for v in i.vehicles if keep(v))) for i in dataset.images)
    return dataclasses.replace(dataset, images=images)


def score_ocr(dataset: EvalDataset, readings: Mapping[tuple[str, str], str], *, confidences: Mapping[tuple[str, str], float] | None = None,
              accept_confidence: float | None = None) -> dict[str, Any]:
    """`readings[(image_id, vehicle_id)]` = raw OCR text for that vehicle's ground-truth plate crop.

    CER compares letters+digits of the prediction (normalized when it parses, raw otherwise) with the
    normalized truth without its dash. With `confidences` and `accept_confidence`, also reports what a single
    reading would publish: accepted = parses and confidence ≥ threshold; accepted precision = correct ÷ accepted."""
    exact_norm = exact_raw = n = 0
    accepted = accepted_ok = 0
    errors = chars = 0
    confusions: Counter[str] = Counter()
    for image in dataset.images:
        for v in image.vehicles:
            truth = v.plate.text_normalized
            if not truth or v.plate.box is None:
                continue
            n += 1
            raw = readings.get((image.image_id, v.vehicle_id), "")
            normalized = normalize_plate(raw)
            exact_norm += normalized == truth
            if confidences is not None and accept_confidence is not None and normalized is not None                     and confidences.get((image.image_id, v.vehicle_id), 0.0) >= accept_confidence:
                accepted += 1
                accepted_ok += normalized == truth
            exact_raw += _alnum(raw) == _alnum(v.plate.text_raw or "")
            distance, subs = edit_script(_alnum(truth), _alnum(normalized or raw))
            errors += distance
            chars += len(_alnum(truth))
            confusions.update(f"{a}->{b}" for a, b in subs)
    return {
        "M3a_exact_normalized": _rate(exact_norm, n),
        "M3b_exact_raw": _rate(exact_raw, n),
        "M3c_cer": {"edits": errors, "chars": chars, "cer": round(errors / chars, 4) if chars else None},
        "M3d_confusions_top20": dict(confusions.most_common(20)),
        **({"accept_confidence": accept_confidence, "accepted_share": _rate(accepted, n), "accepted_precision": _rate(accepted_ok, accepted)}
           if confidences is not None and accept_confidence is not None else {}),
    }


# -- M4 / M5 ---------------------------------------------------------------------------------------------


def emitted_plate(observation: VehicleObservation, accept_confidence: float) -> str | None:
    """What a single frame would publish: a parseable reading at or above the acceptance confidence."""
    if observation.plate_text is None or observation.plate_confidence < accept_confidence:
        return None
    return normalize_plate(observation.plate_text)


def same_object(a: Box, b: Box, iou_threshold: float) -> bool:
    """Same object? Identity is a looser question than localisation quality. Annotation conventions differ — the
    D1 author's plate boxes include the plate frame and are ~1.5x the area of a detector's tight box, so a correct
    read can sit at IoU 0.4 against them. Linking therefore accepts either a modest IoU or mutual centre
    containment; box quality is judged separately by M2 at its own (strict) IoU."""
    if a.iou(b) >= iou_threshold:
        return True
    ax, ay = (a.x1 + a.x2) / 2, (a.y1 + a.y2) / 2
    bx, by = (b.x1 + b.x2) / 2, (b.y1 + b.y2) / 2
    return (b.x1 <= ax <= b.x2 and b.y1 <= ay <= b.y2) and (a.x1 <= bx <= a.x2 and a.y1 <= by <= a.y2)


def score_end_to_end(dataset: EvalDataset, observations: Mapping[str, Sequence[VehicleObservation]], *, accept_confidence: float,
                     iou_threshold: float = 0.5, link_iou: float = 0.3) -> dict[str, Any]:
    """Links each ground-truth vehicle to an observation by vehicle box; a vehicle without a box (plate-only
    datasets) is linked through the plate box the pipeline located, using `same_object` (identity, not localisation).
    M5b needs vehicle boxes: a vehicle known only by its plate cannot be shown to be counted-but-unread."""
    readable_ok = readable_n = 0
    hallucinated = unreadable_n = 0
    counted_unread = boxed_n = 0  # M5b unit: ground-truth vehicle with a box
    anchors: Counter[str] = Counter()
    wrong_reads: list[dict[str, str]] = []
    for image in dataset.images:
        obs = list(observations.get(image.image_id, ()))
        boxed = [v for v in image.vehicles if v.box is not None]
        by_vehicle = dict(greedy_match([v.box for v in boxed if v.box], [o.box for o in obs], iou_threshold))
        plate_only = [v for v in image.vehicles if v.box is None and v.plate.box is not None]
        free = [i for i, o in enumerate(obs) if i not in by_vehicle.values() and o.plate_box is not None]
        plate_boxes = [v.plate.box for v in plate_only if v.plate.box is not None]
        free_boxes = [box for i in free if (box := obs[i].plate_box) is not None]
        by_plate: dict[int, int] = {}
        used_free: set[int] = set()
        for ti, truth_box in enumerate(plate_boxes):  # best IoU first, then centre containment
            ranked = sorted(((truth_box.iou(free_boxes[fi]), fi) for fi in range(len(free_boxes)) if fi not in used_free), reverse=True)
            for _, fi in ranked:
                if same_object(truth_box, free_boxes[fi], link_iou):
                    by_plate[ti] = free[fi]
                    used_free.add(fi)
                    break
        linked = [(v, obs[by_vehicle[i]] if i in by_vehicle else None, "vehicle_box") for i, v in enumerate(boxed)]
        linked += [(v, obs[by_plate[i]] if i in by_plate else None, "plate_box") for i, v in enumerate(plate_only)]
        for vehicle, ob, anchor in linked:
            plate = emitted_plate(ob, accept_confidence) if ob else None
            if anchor == "vehicle_box":
                boxed_n += 1
                counted_unread += ob is not None and plate is None
            p = vehicle.plate
            if p.human_readable == "yes" and p.text_normalized:
                readable_n += 1
                anchors[anchor] += 1
                readable_ok += plate == p.text_normalized
                if plate is not None and plate != p.text_normalized:
                    wrong_reads.append({"image_id": image.image_id, "vehicle_id": vehicle.vehicle_id, "truth": p.text_normalized, "read": plate})
            if p.status in ("missing", "hidden") or p.human_readable == "no":
                unreadable_n += 1
                hallucinated += plate is not None
    return {
        "accept_confidence": accept_confidence,
        "link_iou": link_iou,
        "M4_end_to_end_read_rate": _rate(readable_ok, readable_n),
        "M4_linked_by": dict(sorted(anchors.items())),
        "M4_wrong_read_rate": _rate(len(wrong_reads), readable_n),
        "M5a_hallucination_rate": _rate(hallucinated, unreadable_n),
        "M5b_counted_but_unreadable": _rate(counted_unread, boxed_n),
        "wrong_reads": wrong_reads,
    }
