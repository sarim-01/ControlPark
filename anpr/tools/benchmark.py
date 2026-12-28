"""ANPR stage benchmarks: accuracy on an evaluation manifest and per-stage latency.

    uv run python tools/benchmark.py accuracy --dataset datasets/d10-openimages-v7-val-plates --allow-internal-evaluation-models
    uv run python tools/benchmark.py latency --dataset datasets/d10-openimages-v7-val-plates --allow-internal-evaluation-models

Reports are JSON files in anpr/reports/ (git-ignored) with the environment block embedded. Numbers are labelled
with the machine role; anything not measured on a `site-box` describes that machine only, never the N100.

accuracy: M1 per vehicle model with a score-threshold sweep; M2 per plate model in four set-ups —
  full-frame           plate detector on the whole image (every visible plate in scope)
  gt-vehicle-crops     plate detector on labelled vehicle crops (isolates the plate detector)
  chain:<vehicle>:vehicle-crops / :full-frame / :full-frame-no-orphans
                       the plates the engine hands to the tracker, given that vehicle model's detections at the
                       operating threshold (vehicle misses included; full-frame promotes orphan plates)
latency: each stage alone (10 warm-up + N timed calls on fixed inputs) and the whole engine over dataset images.
"""

from __future__ import annotations

import argparse
import dataclasses
import json
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from controlpark_anpr.engine import AnprEngine
from controlpark_anpr.envinfo import ROLES, backend_problems, collect_environment
from controlpark_anpr.evaluation import (
    EvalDataset,
    GtVehicle,
    load_dataset,
    score_end_to_end,
    score_ocr,
    score_plates,
    score_vehicles,
    subset,
)
from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.metrics import percentile
from controlpark_anpr.models import ANPR_ROOT, resolve_model
from controlpark_anpr.runtime import BACKENDS
from controlpark_anpr.stages import (
    Detection,
    PlateReading,
    build_plate_detector,
    build_plate_reader,
    build_vehicle_detector,
    crop,
)
from controlpark_anpr.tracking import VotingPolicy

REPORT_SCHEMA = "controlpark.anpr-benchmark/1"
VEHICLE_MODELS = ("yolox-nano-coco", "yolox-tiny-coco", "yolox-s-coco", "rf-detr-nano-384-coco")
PLATE_MODELS = ("yolo-v9-t-384-plate", "yolo-v9-s-608-plate")
OCR_MODELS = ("cct-xs-v2-global-ocr", "cct-s-v2-global-ocr")
SWEEP = (0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7)
# Detector scores are not comparable between architectures: the RT-DETR plate model ranks correctly but its
# confidences sit an order of magnitude lower than the end-to-end YOLO model's, so each model needs its own
# operating point (--plate-threshold) and its own sweep grid (--sweep).
VEHICLE_THRESHOLD, PLATE_THRESHOLD = 0.3, 0.25  # worker defaults = operating point
ORPHAN_MIN_SCORE = 0.5  # AnprEngine default
FRAME_SIZES = ((1280, 720), (1920, 1080))


class NullReader:
    """Plate reader stand-in for detection-only runs."""

    def read(self, crops: list[Image]) -> list[PlateReading]:
        return [PlateReading("", 0.0, ()) for _ in crops]


class NoVehicles:
    def detect(self, image: Image) -> list[Detection]:
        return []


def load_image(path: Path) -> Image:
    image = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if image is None:
        raise FileNotFoundError(path)
    return image


def power_state() -> dict[str, Any]:
    import psutil

    battery = psutil.sensors_battery()
    state: dict[str, Any] = {"on_ac": None if battery is None else bool(battery.power_plugged),
                             "battery_percent": None if battery is None else battery.percent}
    if sys.platform == "win32":
        try:
            state["windows_power_scheme"] = subprocess.run(["powercfg", "/getactivescheme"], capture_output=True, text=True, timeout=10).stdout.strip()
        except (OSError, subprocess.SubprocessError) as error:
            state["windows_power_scheme"] = f"unavailable: {error}"
    return state


def system_state() -> dict[str, Any]:
    """Load at a point in time: other applications and memory pressure distort latency on a shared machine."""
    import psutil

    memory = psutil.virtual_memory()
    return {"at_utc": datetime.now(UTC).isoformat(timespec="seconds"), "cpu_percent_1s": psutil.cpu_percent(interval=1.0),
            "ram_available_mb": round(memory.available / 2**20), "ram_total_mb": round(memory.total / 2**20),
            "cpu_freq_mhz": round(psutil.cpu_freq().current) if psutil.cpu_freq() else None}


def report_header(kind: str, role: str, args: argparse.Namespace) -> dict[str, Any]:
    env = collect_environment(role)
    return {
        "report": REPORT_SCHEMA,
        "kind": kind,
        "created_utc": datetime.now(UTC).isoformat(timespec="seconds"),
        "machine_role": role,
        "label": f"{role} measurement — not {'representative of the N100 site box' if role != 'site-box' else 'a lab machine'}",
        "environment": env,
        "environment_problems": backend_problems(env),
        "power": power_state(),
        "system_state_start": system_state(),
        "arguments": {k: (str(v) if isinstance(v, Path) else v) for k, v in vars(args).items() if k != "func"},
    }


def write_report(report: dict[str, Any], path: Path) -> None:
    report["system_state_end"] = system_state()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, indent=1, default=str), encoding="utf-8")
    print(f"report: {path}")


def _above(detections: Iterable[Detection], threshold: float) -> list[Detection]:
    return [d for d in detections if d.score >= threshold]


def _brief(result: dict[str, Any], *keys: str) -> dict[str, Any]:
    return {k: result[k] for k in keys}


def preflight(args: argparse.Namespace, *model_lists: Sequence[str]) -> None:
    """Checks licence policy and file integrity of every requested model before any work starts."""
    for model_id in {m for models in model_lists for m in models}:
        resolve_model(model_id, allow_internal_evaluation=args.allow_internal_evaluation_models)


# -- accuracy --------------------------------------------------------------------------------------------


def run_accuracy(args: argparse.Namespace) -> int:
    plate_threshold, vehicle_threshold, sweep_grid = args.plate_threshold, args.vehicle_threshold, tuple(args.sweep)
    orphan_min = args.orphan_min_score
    if args.chain_vehicle_models and not set(args.chain_vehicle_models) <= set(args.vehicle_models):
        raise SystemExit("--chain-vehicle-models must be a subset of --vehicle-models")
    preflight(args, args.vehicle_models, args.plate_models, args.ocr_models)
    dataset = load_dataset(args.dataset)
    images = dataset.images[: args.limit] if args.limit else dataset.images
    dataset = dataclasses.replace(dataset, images=images)
    report = report_header("accuracy", args.role, args)
    report["dataset"] = {"id": dataset.id, "name": dataset.name, "license": dataset.license, "notes": dataset.notes,
                         "images": len(images), "unlabelled_images_skipped": dataset.unlabelled_images,
                         "has_plate_text": dataset.has_plate_text,
                         "label_coverage": {"vehicles": dataset.vehicle_coverage, "plates": dataset.plate_coverage}}
    report["operating_thresholds"] = {"vehicle": vehicle_threshold, "plate": plate_threshold, "orphan_plate": orphan_min}
    report["not_available"] = [] if dataset.has_plate_text else [
        "M3 (OCR) — dataset has no plate text", "M4 (end-to-end read) — dataset has no plate text",
        "M5a (hallucination) — dataset has no plate readability labels"]
    allow = args.allow_internal_evaluation_models
    vehicle_preds: dict[str, dict[str, list[Detection]]] = {}
    report["vehicle"] = []
    for model_id in args.vehicle_models:
        detector = build_vehicle_detector(resolve_model(model_id, allow_internal_evaluation=allow), args.backend, score_threshold=min(sweep_grid), threads=args.threads)
        started = time.perf_counter()
        preds = {image.image_id: detector.detect(load_image(image.path)) for image in images}
        vehicle_preds[model_id] = preds
        operating = score_vehicles(dataset, {k: _above(v, vehicle_threshold) for k, v in preds.items()})
        sweep = {f"{t:g}": _brief(score_vehicles(dataset, {k: _above(v, t) for k, v in preds.items()}), "M1a_presence_recall", "M1b_presence_precision")
                 for t in sweep_grid}
        report["vehicle"].append({"model": model_id, "threshold": vehicle_threshold, **operating, "sweep": sweep,
                                  "wall_s": round(time.perf_counter() - started, 1)})
        print(f"vehicle {model_id}: M1a {operating['M1a_presence_recall']}  M1b {operating['M1b_presence_precision']}")

    report["plate"] = []
    for model_id in args.plate_models:  # empty list = vehicle stage only
        detector = build_plate_detector(resolve_model(model_id, allow_internal_evaluation=allow), args.backend, score_threshold=min(sweep_grid), threads=args.threads)

        started = time.perf_counter()
        full = {image.image_id: detector.detect(load_image(image.path)) for image in images}
        gt_vehicles = {image.image_id: [Detection(v.box, 1.0, v.type) for v in image.vehicles if v.box is not None] for image in images}
        gt_engine = AnprEngine(NoVehicles(), detector, NullReader(), plate_search="vehicle-crops")
        gt_crops = {image.image_id: list(gt_engine.locate_plates(load_image(image.path), gt_vehicles[image.image_id])[0].values()) for image in images}
        setups: dict[str, Any] = {}
        for name, preds, scope in (("full-frame", full, "all-visible"), ("gt-vehicle-crops", gt_crops, "gt-vehicles")):
            operating = score_plates(dataset, {k: _above(v, plate_threshold) for k, v in preds.items()}, scope=scope)  # type: ignore[arg-type]
            sweep = {f"{t:g}": _brief(score_plates(dataset, {k: _above(v, t) for k, v in preds.items()}, scope=scope), "M2a_plate_recall", "M2b_plate_precision")  # type: ignore[arg-type]
                     for t in sweep_grid}
            setups[name] = {**operating, "sweep": sweep}
        operating_plates = AtLeast(detector, plate_threshold)
        for vehicle_id in args.chain_vehicle_models or list(vehicle_preds):
            cached = CachedVehicles(vehicle_preds[vehicle_id], vehicle_threshold)
            for name, search, orphan in (("vehicle-crops", "vehicle-crops", None), ("full-frame", "full-frame", orphan_min),
                                         ("full-frame-no-orphans", "full-frame", None)):
                engine = AnprEngine(cached, operating_plates, NullReader(), plate_search=search, orphan_min_score=orphan)  # type: ignore[arg-type]
                delivered: dict[str, list[Detection]] = {}
                for image in images:
                    cached.current = image.image_id
                    observations = engine.process(load_image(image.path)).observations
                    delivered[image.image_id] = [Detection(o.plate_box, 1.0, "plate") for o in observations if o.plate_box is not None]
                setups[f"chain:{vehicle_id}:{name}"] = score_plates(dataset, delivered, scope="all-visible")
        report["plate"].append({"model": model_id, "threshold": plate_threshold, "setups": setups, "wall_s": round(time.perf_counter() - started, 1)})
        for name, result in setups.items():
            print(f"plate {model_id} {name}: M2a {result['M2a_plate_recall']}  M2b {result['M2b_plate_precision']}")

    if dataset.has_plate_text:
        report["ocr"], report["end_to_end"] = run_text_metrics(args, dataset, vehicle_preds, plate_threshold, vehicle_threshold, orphan_min)
    write_report(report, args.out or ANPR_ROOT / "reports" / f"accuracy-{dataset.id}-{args.role}-{args.backend}.json")
    return 0


class AtLeast:
    """Applies the operating score threshold to a detector built with the low sweep threshold."""

    def __init__(self, detector: Any, threshold: float) -> None:
        self.detector, self.threshold = detector, threshold

    def detect(self, image: Image) -> list[Detection]:
        return _above(self.detector.detect(image), self.threshold)


class CachedVehicles:
    """Replays one vehicle model's stored detections so end-to-end runs do not repeat vehicle inference."""

    def __init__(self, predictions: dict[str, list[Detection]], threshold: float) -> None:
        self.predictions = predictions
        self.threshold = threshold
        self.current = ""

    def detect(self, image: Image) -> list[Detection]:
        return _above(self.predictions[self.current], self.threshold)


OCR_CATEGORIES: dict[str, Callable[[GtVehicle], bool]] = {
    "rows=1": lambda v: v.plate.rows == 1,
    "rows=2": lambda v: v.plate.rows == 2,
    "style=punjab": lambda v: v.plate.style == "punjab",
    "style=islamabad": lambda v: v.plate.style == "islamabad",
    "style=non-standard": lambda v: v.plate.style == "non-standard",
    "plate h<64px": lambda v: v.plate.box is not None and v.plate.box.height < 64,
    "plate h>=64px": lambda v: v.plate.box is not None and v.plate.box.height >= 64,
}


def run_text_metrics(args: argparse.Namespace, dataset: EvalDataset, vehicle_preds: dict[str, dict[str, list[Detection]]],
                     plate_threshold: float = PLATE_THRESHOLD, vehicle_threshold: float = VEHICLE_THRESHOLD,
                     orphan_min: float = ORPHAN_MIN_SCORE) -> tuple[list[Any], list[Any]]:
    """M3 on ground-truth plate crops per OCR model; M4/M5 through the engine for every configured combination."""
    allow = args.allow_internal_evaluation_models
    accept = VotingPolicy().min_confidence
    readers = {m: build_plate_reader(resolve_model(m, allow_internal_evaluation=allow), args.backend, threads=args.threads) for m in args.ocr_models}
    ocr_results = []
    for model_id, reader in readers.items():
        readings: dict[tuple[str, str], str] = {}
        confidences: dict[tuple[str, str], float] = {}
        for image in dataset.images:
            frame = load_image(image.path)
            for v in image.vehicles:
                if v.plate.box is not None and v.plate.text_normalized:
                    reading = reader.read([np.ascontiguousarray(crop(frame, v.plate.box))])[0]
                    readings[(image.image_id, v.vehicle_id)] = reading.text
                    confidences[(image.image_id, v.vehicle_id)] = reading.confidence
        overall = score_ocr(dataset, readings, confidences=confidences, accept_confidence=accept)
        by_category = {name: _brief(score_ocr(subset(dataset, keep), readings), "M3a_exact_normalized", "M3c_cer") for name, keep in OCR_CATEGORIES.items()}
        ocr_results.append({"model": model_id, **overall, "by_category": by_category,
                            "readings": {f"{i}#{v}": {"read": t, "confidence": round(confidences[(i, v)], 3)} for (i, v), t in sorted(readings.items())}})
        print(f"ocr {model_id}: M3a {overall['M3a_exact_normalized']}  CER {overall['M3c_cer']}")

    e2e_results = []
    frames = {image.image_id: load_image(image.path) for image in dataset.images}
    for plate_id in args.plate_models:
        plate_det = build_plate_detector(resolve_model(plate_id, allow_internal_evaluation=allow), args.backend, score_threshold=plate_threshold, threads=args.threads)
        for vehicle_id, preds in vehicle_preds.items():
            cached = CachedVehicles(preds, vehicle_threshold)
            for ocr_id, reader in readers.items():
                for search in ("vehicle-crops", "full-frame"):
                    engine = AnprEngine(cached, plate_det, reader, plate_search=search, orphan_min_score=orphan_min)
                    observations = {}
                    for image_id, frame in frames.items():
                        cached.current = image_id
                        observations[image_id] = engine.process(frame).observations
                    result = score_end_to_end(dataset, observations, accept_confidence=accept)
                    e2e_results.append({"vehicle": vehicle_id, "plate": plate_id, "ocr": ocr_id, "plate_search": search, **result})
                    print(f"e2e {vehicle_id}+{plate_id}+{ocr_id} {search}: M4 {result['M4_end_to_end_read_rate']}  wrong {result['M4_wrong_read_rate']}")
    return ocr_results, e2e_results


# -- latency ---------------------------------------------------------------------------------------------


def timed(call: Callable[[], object], *, warmup: int, runs: int) -> list[float]:
    for _ in range(warmup):
        call()
    samples = []
    for _ in range(runs):
        started = time.perf_counter()
        call()
        samples.append((time.perf_counter() - started) * 1000)
    return samples


def summarize(samples_ms: Sequence[float]) -> dict[str, Any]:
    if not samples_ms:
        return {"n": 0}
    mean = sum(samples_ms) / len(samples_ms)
    return {"n": len(samples_ms), "mean": round(mean, 2), "p50": round(percentile(samples_ms, 50) or 0, 2),
            "p95": round(percentile(samples_ms, 95) or 0, 2), "p99": round(percentile(samples_ms, 99) or 0, 2),
            "max": round(max(samples_ms), 2), "throughput_per_s": round(1000 / mean, 2) if mean else None}


def latency_inputs(dataset: EvalDataset) -> dict[str, Image]:
    """Fixed, real inputs: the image with the largest labelled vehicle, that vehicle's crop, and the largest plate crop."""
    best_vehicle = max(((i, v) for i in dataset.images for v in i.vehicles if v.box), key=lambda iv: iv[1].box.area)  # type: ignore[union-attr]
    best_plate = max(((i, v) for i in dataset.images for v in i.vehicles if v.plate.box), key=lambda iv: iv[1].plate.box.area)  # type: ignore[union-attr]
    scene = load_image(best_vehicle[0].path)
    inputs = {f"frame-{w}x{h}": cv2.resize(scene, (w, h), interpolation=cv2.INTER_LINEAR) for w, h in FRAME_SIZES}
    inputs["vehicle-crop"] = np.ascontiguousarray(crop(scene, best_vehicle[1].box, pad=0.05))  # type: ignore[arg-type]
    inputs["plate-crop"] = np.ascontiguousarray(crop(load_image(best_plate[0].path), best_plate[1].plate.box))  # type: ignore[arg-type]
    return inputs


def run_latency(args: argparse.Namespace) -> int:
    preflight(args, args.vehicle_models, args.plate_models, args.ocr_models, args.e2e_vehicle_models, args.e2e_plate_models, args.e2e_ocr_models)
    dataset = load_dataset(args.dataset)
    report = report_header("latency", args.role, args)
    if report["power"].get("on_ac") is False:
        print("warning: running on battery; requires AC power", file=sys.stderr)
    inputs = latency_inputs(dataset)
    report["inputs"] = {name: list(image.shape) for name, image in inputs.items()}
    report["protocol"] = {"warmup": args.warmup, "runs": args.runs, "threads": args.threads, "timer": "time.perf_counter",
                          "stage_time_includes": "pre-processing, inference and post-processing (the full stage call)"}
    allow = args.allow_internal_evaluation_models
    stages: list[dict[str, Any]] = []
    for backend in args.backends:
        for model_id in args.vehicle_models:
            det = build_vehicle_detector(resolve_model(model_id, allow_internal_evaluation=allow), backend, score_threshold=VEHICLE_THRESHOLD, threads=args.threads)
            for name in ("frame-1280x720", "frame-1920x1080"):
                image = inputs[name]
                stages.append({"stage": "vehicle", "model": model_id, "backend": backend, "input": name,
                               **summarize(timed(lambda: det.detect(image), warmup=args.warmup, runs=args.runs))})  # noqa: B023
                print(f"{backend} vehicle {model_id} {name}: {stages[-1]['p50']} / {stages[-1]['p95']} ms")
        for model_id in args.plate_models:
            pdet = build_plate_detector(resolve_model(model_id, allow_internal_evaluation=allow), backend, score_threshold=PLATE_THRESHOLD, threads=args.threads)
            for name in ("vehicle-crop", "frame-1280x720", "frame-1920x1080"):
                image = inputs[name]
                stages.append({"stage": "plate", "model": model_id, "backend": backend, "input": name,
                               **summarize(timed(lambda: pdet.detect(image), warmup=args.warmup, runs=args.runs))})  # noqa: B023
                print(f"{backend} plate {model_id} {name}: {stages[-1]['p50']} / {stages[-1]['p95']} ms")
        for model_id in args.ocr_models:
            reader = build_plate_reader(resolve_model(model_id, allow_internal_evaluation=allow), backend, threads=args.threads)
            for batch in (1, 4):
                crops = [inputs["plate-crop"]] * batch
                stages.append({"stage": "ocr", "model": model_id, "backend": backend, "input": f"plate-crop x{batch}",
                               **summarize(timed(lambda: reader.read(crops), warmup=args.warmup, runs=args.runs))})  # noqa: B023
                print(f"{backend} ocr {model_id} batch {batch}: {stages[-1]['p50']} / {stages[-1]['p95']} ms")
    report["stages"] = stages

    frames = [load_image(image.path) for image in dataset.images[: args.e2e_frames + args.warmup]]
    report["end_to_end_frames"] = {"count": len(frames) - args.warmup, "warmup": args.warmup,
                                   "resolutions": sorted({f"{f.shape[1]}x{f.shape[0]}" for f in frames})[:10]}
    e2e: list[dict[str, Any]] = []
    for backend in args.backends:
        readers = {m: build_plate_reader(resolve_model(m, allow_internal_evaluation=allow), backend, threads=args.threads) for m in args.e2e_ocr_models}
        plates = {m: build_plate_detector(resolve_model(m, allow_internal_evaluation=allow), backend, score_threshold=PLATE_THRESHOLD, threads=args.threads) for m in args.e2e_plate_models}
        for vehicle_id in args.e2e_vehicle_models:
            vehicles = build_vehicle_detector(resolve_model(vehicle_id, allow_internal_evaluation=allow), backend, score_threshold=VEHICLE_THRESHOLD, threads=args.threads)
            for plate_id, plate_det in plates.items():
                for ocr_id, reader in readers.items():
                    for search in args.e2e_searches:
                        engine = AnprEngine(vehicles, plate_det, reader, plate_search=search)
                        per_stage: dict[str, list[float]] = {"vehicle_ms": [], "plate_ms": [], "ocr_ms": [], "total_ms": []}
                        counts = {"vehicles": 0, "plates": 0, "reads": 0}
                        for index, frame in enumerate(frames):
                            result = engine.process(frame)
                            if index < args.warmup:
                                continue
                            for key in per_stage:
                                per_stage[key].append(result.timings_ms[key])
                            counts["vehicles"] += len(result.vehicles)
                            counts["plates"] += sum(o.plate_box is not None for o in result.observations)
                            counts["reads"] += sum(o.plate_text is not None for o in result.observations)
                        e2e.append({"backend": backend, "vehicle": vehicle_id, "plate": plate_id, "ocr": ocr_id, "plate_search": search,
                                    "per_stage_ms": {k: summarize(v) for k, v in per_stage.items()}, "totals": counts})
                        total = e2e[-1]["per_stage_ms"]["total_ms"]
                        print(f"{backend} e2e {vehicle_id}+{plate_id}+{ocr_id} {search}: p50 {total['p50']} p95 {total['p95']} ms")
    report["end_to_end"] = e2e
    write_report(report, args.out or ANPR_ROOT / "reports" / f"latency-{args.role}-threads{args.threads}.json")
    return 0


# -- external readings (e.g. PP-OCR from anpr/envs/ppocr) --------------------------------------------------


def run_score_readings(args: argparse.Namespace) -> int:
    """Scores OCR readings produced in another environment with the same M3 code and categories."""
    dataset = load_dataset(args.dataset)
    source = json.loads(args.readings.read_text(encoding="utf-8"))
    if source.get("dataset") not in (None, dataset.id):
        raise SystemExit(f"readings are for {source['dataset']}, not {dataset.id}")
    keyed = {tuple(key.split("#", 1)): value for key, value in source["readings"].items()}
    readings = {k: str(v["read"]) for k, v in keyed.items()}
    confidences = {k: float(v["confidence"]) for k, v in keyed.items()}
    overall = score_ocr(dataset, readings, confidences=confidences, accept_confidence=VotingPolicy().min_confidence)  # type: ignore[arg-type]
    by_category = {name: _brief(score_ocr(subset(dataset, keep), readings), "M3a_exact_normalized", "M3c_cer")  # type: ignore[arg-type]
                   for name, keep in OCR_CATEGORIES.items()}
    report = report_header("ocr-readings", args.role, args)
    report.update({"dataset": {"id": dataset.id, "name": dataset.name, "license": dataset.license, "notes": dataset.notes},
                   "readings_source": {k: v for k, v in source.items() if k != "readings"},
                   "ocr": [{"model": source.get("candidate", str(args.readings)), **overall, "by_category": by_category}]})
    print(f"{source.get('candidate')}: M3a {overall['M3a_exact_normalized']}  CER {overall['M3c_cer']}")
    write_report(report, args.out or ANPR_ROOT / "reports" / f"ocr-{source.get('candidate', 'external')}-{dataset.id}.json")
    return 0


# -- CLI -------------------------------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    sub = parser.add_subparsers(dest="command", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--dataset", type=Path, required=True)
    common.add_argument("--role", choices=ROLES, default="dev-laptop")
    common.add_argument("--threads", type=int, default=None)
    common.add_argument("--allow-internal-evaluation-models", action="store_true",
                        help="load internal-evaluation weights; benchmarks only")
    common.add_argument("--vehicle-models", nargs="+", default=list(VEHICLE_MODELS))
    common.add_argument("--plate-models", nargs="*", default=list(PLATE_MODELS), help="empty = vehicle stage only")
    common.add_argument("--out", type=Path, default=None)

    acc = sub.add_parser("accuracy", parents=[common])
    acc.add_argument("--backend", choices=BACKENDS, default="onnxruntime")
    acc.add_argument("--chain-vehicle-models", nargs="*", default=None, help="vehicle models for chain:* set-ups (default: all evaluated)")
    acc.add_argument("--ocr-models", nargs="+", default=list(OCR_MODELS), help="M3/M4 (only when the dataset has plate text)")
    acc.add_argument("--limit", type=int, default=None, help="first N images only (smoke runs)")
    acc.add_argument("--plate-threshold", type=float, default=PLATE_THRESHOLD, help="operating point of the plate detector")
    acc.add_argument("--vehicle-threshold", type=float, default=VEHICLE_THRESHOLD)
    acc.add_argument("--sweep", nargs="+", type=float, default=list(SWEEP), help="plate-score grid for the sweep table")
    acc.add_argument("--orphan-min-score", type=float, default=ORPHAN_MIN_SCORE,
                     help="promote a plate outside every vehicle above this score; must be calibrated per detector")
    acc.set_defaults(func=run_accuracy)

    lat = sub.add_parser("latency", parents=[common])
    lat.add_argument("--backends", nargs="+", choices=BACKENDS, default=list(BACKENDS))
    lat.add_argument("--ocr-models", nargs="+", default=list(OCR_MODELS))
    lat.add_argument("--warmup", type=int, default=10)
    lat.add_argument("--runs", type=int, default=100)
    lat.add_argument("--e2e-frames", type=int, default=100)
    lat.add_argument("--e2e-vehicle-models", nargs="+", default=list(VEHICLE_MODELS))
    lat.add_argument("--e2e-plate-models", nargs="+", default=["yolo-v9-t-384-plate"])
    lat.add_argument("--e2e-ocr-models", nargs="+", default=["cct-s-v2-global-ocr"])
    lat.add_argument("--e2e-searches", nargs="+", choices=("vehicle-crops", "full-frame"), default=["vehicle-crops", "full-frame"])
    lat.set_defaults(func=run_latency)

    score = sub.add_parser("score-readings", help="score OCR readings produced elsewhere (e.g. anpr/envs/ppocr/read_plates.py)")
    score.add_argument("--dataset", type=Path, required=True)
    score.add_argument("--readings", type=Path, required=True)
    score.add_argument("--role", choices=ROLES, default="dev-laptop")
    score.add_argument("--out", type=Path, default=None)
    score.set_defaults(func=run_score_readings)

    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
