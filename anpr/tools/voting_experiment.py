"""Temporal voting experiment (Phase 2, mission H): does seeing a vehicle for N frames produce a reliable plate?

    uv run python tools/voting_experiment.py --dataset datasets/d1-kaggle-ubaid-pk-plates --allow-internal-evaluation-models

Each labelled still becomes a deterministic **synthetic approach sequence**: the camera window closes in on the
vehicle while scale, position, blur and noise change frame by frame (seeded, so runs are reproducible). Every
frame goes through the real engine, and the real tracker decides with a given voting policy.

**This is synthetic evidence.** It shows what voting does to the pipeline's own read distribution; it is not
footage of a Pakistani gate and does not measure field accuracy. Frame-to-frame variation here comes from
resampling one photo, so it understates the diversity of real video (different angles, lighting, motion blur of
a moving vehicle) and probably flatters agreement between frames.

Reported per policy: exact reads, wrong reads, honest failures (no plate published), duplicate sightings per
vehicle, frames to decision, and votes behind the decision.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from controlpark_anpr.engine import AnprEngine
from controlpark_anpr.envinfo import ROLES, collect_environment
from controlpark_anpr.evaluation import EvalDataset, load_dataset
from controlpark_anpr.ingest.frame import Image
from controlpark_anpr.metrics import Rate
from controlpark_anpr.models import ANPR_ROOT, resolve_model
from controlpark_anpr.runtime import BACKENDS
from controlpark_anpr.stages import Box, build_plate_detector, build_plate_reader, build_vehicle_detector
from controlpark_anpr.tracking import PlateTracker, TrackerPolicy, VotingPolicy


@dataclass(frozen=True, slots=True)
class ClipSpec:
    frames: int = 20
    start_scale: float = 1.0  # window width as a share of the photo
    end_scale: float = 0.55
    jitter_px: int = 6  # hand-held camera shake
    blur_max: int = 3  # motion blur kernel on the earliest (most distant) frames
    noise_sigma: float = 3.0
    size: tuple[int, int] = (1280, 720)


def build_clip(photo: Image, plate: Box, spec: ClipSpec, seed: int) -> list[Image]:
    """Deterministic approach sequence: the window shrinks towards the plate with shake, blur and sensor noise."""
    rng = np.random.default_rng(seed)
    height, width = photo.shape[:2]
    aspect = spec.size[0] / spec.size[1]
    base_w = min(width, height * aspect)
    cx, cy = (plate.x1 + plate.x2) / 2, (plate.y1 + plate.y2) / 2
    frames = []
    for index in range(spec.frames):
        t = index / max(1, spec.frames - 1)
        win_w = base_w * (spec.start_scale - (spec.start_scale - spec.end_scale) * t)
        win_h = win_w / aspect
        ox = (width / 2) * (1 - t) + cx * t - win_w / 2 + rng.integers(-spec.jitter_px, spec.jitter_px + 1)
        oy = (height / 2) * (1 - t) + cy * t - win_h / 2 + rng.integers(-spec.jitter_px, spec.jitter_px + 1)
        ox = float(min(max(0.0, ox), max(0.0, width - win_w)))
        oy = float(min(max(0.0, oy), max(0.0, height - win_h)))
        window = photo[int(oy) : int(oy + win_h), int(ox) : int(ox + win_w)]
        frame = cv2.resize(window, spec.size, interpolation=cv2.INTER_AREA)
        blur = round(spec.blur_max * (1 - t))  # distant frames are the blurred ones
        if blur >= 1:
            k = 2 * blur + 1
            frame = cv2.GaussianBlur(frame, (k, k), 0)
        if spec.noise_sigma > 0:
            noise = rng.normal(0, spec.noise_sigma, frame.shape)
            frame = np.clip(frame.astype(np.float32) + noise, 0, 255).astype(np.uint8)
        frames.append(np.ascontiguousarray(frame))
    return frames


POLICIES: dict[str, VotingPolicy] = {
    "single-observation": VotingPolicy(min_votes=1, min_share=0.0, min_confidence=0.5, min_reading_confidence=0.2),
    "best-of-3": VotingPolicy(min_votes=3, min_share=0.6, min_confidence=0.5, min_reading_confidence=0.2),
    "best-of-5": VotingPolicy(min_votes=5, min_share=0.6, min_confidence=0.5, min_reading_confidence=0.2),
    "best-of-10": VotingPolicy(min_votes=10, min_share=0.6, min_confidence=0.5, min_reading_confidence=0.2),
    "best-of-20": VotingPolicy(min_votes=20, min_share=0.6, min_confidence=0.5, min_reading_confidence=0.2),
    "best-of-5-strict-share": VotingPolicy(min_votes=5, min_share=0.8, min_confidence=0.6, min_reading_confidence=0.3),
}


def run_policy(clips: list[tuple[str, str, list[Any]]], policy: VotingPolicy, tracker_policy: TrackerPolicy) -> dict[str, Any]:
    """`clips` are pre-computed per-frame observations, so every policy sees identical model output."""
    exact = wrong = silent = duplicate_tickets = other_vehicles = 0
    decision_frames: list[int] = []
    votes: list[int] = []
    details = []
    for image_id, truth, per_frame in clips:
        tracker = PlateTracker(image_id, tracker=tracker_policy, voting=policy)
        sightings = []
        for sequence, observations in enumerate(per_frame, 1):
            sightings += tracker.update(sequence, 1000 * sequence, observations)
        sightings += tracker.flush(1000 * (len(per_frame) + 1))
        with_plate = [s for s in sightings if s.plate is not None]
        # A D1 photo often contains other parked or passing vehicles, which legitimately become their own
        # sightings. Only a repeat of the *target* plate is a duplicate ticket.
        duplicate_tickets += max(0, sum(1 for s in with_plate if s.plate == truth) - 1)
        other_vehicles += len(sightings) - sum(1 for s in with_plate if s.plate == truth)
        published = with_plate[0] if with_plate else None
        if published is None:
            silent += 1
        elif published.plate == truth:
            exact += 1
        else:
            wrong += 1
        if published is not None:
            decision_frames.append(published.last_sequence)
            votes.append(published.votes)
        details.append({"image_id": image_id, "truth": truth, "published": published.plate if published else None,
                        "sightings": len(sightings), "frames_to_decision": published.last_sequence if published else None,
                        "votes": published.votes if published else None,
                        "confidence": round(published.confidence, 3) if published else None})
    total = len(clips)
    return {
        "exact": Rate(exact, total).as_dict(),
        "wrong": Rate(wrong, total).as_dict(),
        "no_plate_published": Rate(silent, total).as_dict(),
        "precision_of_published": Rate(exact, exact + wrong).as_dict(),
        "duplicate_tickets_for_target": duplicate_tickets,
        "other_vehicle_sightings": other_vehicles,
        "frames_to_decision_median": int(np.median(decision_frames)) if decision_frames else None,
        "votes_median": int(np.median(votes)) if votes else None,
        "details": details,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--vehicle-model", default="yolox-tiny-coco")
    parser.add_argument("--plate-model", default="yolo-v9-t-384-plate")
    parser.add_argument("--ocr-model", default="cct-s-v2-global-ocr")
    parser.add_argument("--backend", choices=BACKENDS, default="onnxruntime")
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--frames", type=int, default=20)
    parser.add_argument("--limit", type=int, default=None, help="first N labelled plates (smoke runs)")
    parser.add_argument("--seed", type=int, default=20260920)
    parser.add_argument("--allow-internal-evaluation-models", action="store_true")
    parser.add_argument("--role", choices=ROLES, default="dev-laptop")
    parser.add_argument("--out", type=Path, default=None)
    args = parser.parse_args(argv)

    allow = args.allow_internal_evaluation_models
    dataset: EvalDataset = load_dataset(args.dataset)
    engine = AnprEngine(
        build_vehicle_detector(resolve_model(args.vehicle_model, allow_internal_evaluation=allow), args.backend, threads=args.threads),
        build_plate_detector(resolve_model(args.plate_model, allow_internal_evaluation=allow), args.backend, score_threshold=0.25, threads=args.threads),
        build_plate_reader(resolve_model(args.ocr_model, allow_internal_evaluation=allow), args.backend, threads=args.threads),
        plate_search="full-frame",
    )
    spec = ClipSpec(frames=args.frames)

    targets = [(image, v) for image in dataset.images for v in image.vehicles if v.plate.box is not None and v.plate.text_normalized]
    if args.limit:
        targets = targets[: args.limit]
    clips: list[tuple[str, str, list[Any]]] = []
    for index, (image, vehicle) in enumerate(targets):
        photo = cv2.imread(str(image.path), cv2.IMREAD_COLOR)
        assert photo is not None and vehicle.plate.box is not None and vehicle.plate.text_normalized is not None
        per_frame = [engine.process(frame).observations for frame in build_clip(photo, vehicle.plate.box, spec, args.seed + index)]
        clips.append((f"{image.image_id}#{vehicle.vehicle_id}", vehicle.plate.text_normalized, per_frame))
        if (index + 1) % 10 == 0:
            print(f"{index + 1}/{len(targets)} clips processed")

    tracker_policy = TrackerPolicy()
    report: dict[str, Any] = {
        "report": "controlpark.anpr-voting/1",
        "created_utc": datetime.now(UTC).isoformat(timespec="seconds"),
        "evidence_class": "synthetic — approach sequences resampled from single Pakistani photos, not gate video",
        "dataset": {"id": dataset.id, "clips": len(clips), "frames_per_clip": spec.frames, "seed": args.seed},
        "clip_spec": {k: v for k, v in vars(spec).items() if not k.startswith("_")} if hasattr(spec, "__dict__") else
                     {f: getattr(spec, f) for f in ("frames", "start_scale", "end_scale", "jitter_px", "blur_max", "noise_sigma", "size")},
        "configuration": {"vehicle": args.vehicle_model, "plate": args.plate_model, "ocr": args.ocr_model,
                          "backend": args.backend, "plate_search": "full-frame", "tracker": vars(tracker_policy) if hasattr(tracker_policy, "__dict__") else
                          {f: getattr(tracker_policy, f) for f in ("iou_threshold", "max_missed_frames", "min_hits")}},
        "environment": collect_environment(args.role),
        "policies": {},
    }
    for name, policy in POLICIES.items():
        if policy.min_votes > spec.frames:
            continue
        result = run_policy(clips, policy, tracker_policy)
        report["policies"][name] = {"policy": {f: getattr(policy, f) for f in ("min_votes", "min_share", "min_confidence", "min_reading_confidence")}, **result}
        print(f"{name:24s} exact {result['exact']['k']:3d}/{result['exact']['n']}  wrong {result['wrong']['k']:3d}  "
              f"silent {result['no_plate_published']['k']:3d}  duplicate-tickets {result['duplicate_tickets_for_target']}  "
              f"frames→decision {result['frames_to_decision_median']}")

    out = args.out or ANPR_ROOT / "reports" / f"voting-{dataset.id}.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=1, default=str), encoding="utf-8")
    print(f"report: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
