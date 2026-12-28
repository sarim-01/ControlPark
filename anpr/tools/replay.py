"""Replay tool: runs a recorded video through the full worker (ingest → engine → tracker → sightings) and
compares the sightings with expected labels.

    uv run python tools/replay.py run --config camera.json --expect expected.json [--out report.json]
    uv run python tools/replay.py synth --image photo.jpg --plate-box x,y,w,h --out clip.avi

run      The worker config's `camera` must be a `file` source. Outputs go to a temporary folder, never to the
         configured outbox. expected.json: {"sightings": [{"plate": "LEA-1234"}, {"plate": null}, ...]}
         (null = a vehicle whose plate is not expected to be read). Exit code 0 = every expected plate read,
         nothing unexpected and the vehicle count matches; 1 = mismatch (usable as a regression test);
         2 = configuration error.
synth    Builds a synthetic "approach" clip from one still photo: a camera window that starts on the whole
         photo and closes in on the plate. For pipeline regression tests only — it is not recorded video and
         says nothing about accuracy on real traffic.
"""

from __future__ import annotations

import argparse
import json
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from controlpark_anpr.models import ModelPolicyError
from controlpark_anpr.worker import EXIT_CONFIG, Worker, WorkerConfig, WorkerConfigError, build_engine


def compare(expected: list[str | None], emitted: list[str | None]) -> dict[str, Any]:
    """Multiset comparison of normalized plates, plus the vehicle count."""
    want, got = Counter(p for p in expected if p), Counter(p for p in emitted if p)
    matched = want & got
    return {
        "expected_vehicles": len(expected),
        "emitted_sightings": len(emitted),
        "count_matches": len(expected) == len(emitted),
        "plates_expected": sum(want.values()),
        "plates_matched": sum(matched.values()),
        "plates_missing": sorted((want - got).elements()),
        "plates_unexpected": sorted((got - want).elements()),
        "unread_sightings": sum(1 for p in emitted if p is None),
    }


def run_replay(args: argparse.Namespace) -> int:
    try:
        data = json.loads(args.config.read_text(encoding="utf-8"))
        expected = [s.get("plate") for s in json.loads(args.expect.read_text(encoding="utf-8"))["sightings"]]
        with tempfile.TemporaryDirectory(prefix="replay-") as tmp:
            data = {**data, "output": {"events_path": str(Path(tmp) / "events.jsonl"), "crops_dir": str(Path(tmp) / "crops")},
                    "health": {**data.get("health", {}), "path": str(Path(tmp) / "health.json"), "http_port": None}}
            config = WorkerConfig.from_mapping(data, base_dir=args.config.parent)
            if config.camera.source_type != "file":
                raise WorkerConfigError("replay needs a file source")
            worker = Worker(config, build_engine(config))
            code = worker.run()
            records = [json.loads(line) for line in config.events_path.read_text(encoding="utf-8").splitlines()] if config.events_path.exists() else []
            health = json.loads(config.health_path.read_text(encoding="utf-8"))
    except (WorkerConfigError, ModelPolicyError, OSError, ValueError, KeyError) as error:
        print(f"configuration error: {error}", file=sys.stderr)
        return EXIT_CONFIG
    emitted = [r["payload"]["plate"] for r in records]
    result = compare(expected, emitted)
    report = {
        "report": "controlpark.anpr-replay/1",
        "video": config.camera.uri,
        "models": {"vehicle": config.vehicle_model, "plate": config.plate_model, "ocr": config.ocr_model, "backend": config.backend,
                   "plate_search": config.plate_search},
        "worker_exit_code": code,
        "comparison": result,
        "sightings": [{"plate": r["payload"]["plate"], "plateRaw": r["payload"]["plateRaw"], "confidence": r["payload"]["confidence"],
                       "reason": r["reason"], "frames_seen": r["frames_seen"], "votes": r["votes"],
                       "decision_ms": r["decided_at_ms"] - r["first_seen_ms"]} for r in records],
        "frames_processed": health["frames_processed"],
        "stage_latency_ms": health["stage_latency_ms"],
    }
    text = json.dumps(report, indent=1)
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(text, encoding="utf-8")
    print(text)
    ok = code == 0 and result["count_matches"] and not result["plates_missing"] and not result["plates_unexpected"]
    return 0 if ok else 1


def synth_clip(image: np.ndarray, plate_box: tuple[int, int, int, int], out: Path, *, frames: int = 30, fps: float = 10.0,
               size: tuple[int, int] = (1280, 720), end_scale: float = 0.6) -> Path:
    """Window starts as the largest `size`-shaped crop of the photo and shrinks towards the plate centre."""
    height, width = image.shape[:2]
    aspect = size[0] / size[1]
    full_w = min(width, height * aspect)
    x, y, w, h = plate_box
    cx, cy = x + w / 2, y + h / 2
    writer = cv2.VideoWriter(str(out), cv2.VideoWriter_fourcc(*"MJPG"), fps, size)
    if not writer.isOpened():
        raise OSError(f"cannot write {out}")
    for i in range(frames):
        t = i / max(1, frames - 1)
        win_w = full_w * (1 - (1 - end_scale) * t)
        win_h = win_w / aspect
        # move from the photo centre towards the plate centre, keeping the window inside the photo
        ox = (width / 2) * (1 - t) + cx * t - win_w / 2
        oy = (height / 2) * (1 - t) + cy * t - win_h / 2
        ox, oy = min(max(0.0, ox), width - win_w), min(max(0.0, oy), height - win_h)
        window = image[int(oy) : int(oy + win_h), int(ox) : int(ox + win_w)]
        writer.write(cv2.resize(window, size, interpolation=cv2.INTER_AREA))
    writer.release()
    return out


def run_synth(args: argparse.Namespace) -> int:
    image = cv2.imread(str(args.image), cv2.IMREAD_COLOR)
    if image is None:
        print(f"cannot read {args.image}", file=sys.stderr)
        return EXIT_CONFIG
    box = tuple(int(v) for v in args.plate_box.split(","))
    synth_clip(image, box, args.out, frames=args.frames, fps=args.fps)  # type: ignore[arg-type]
    print(args.out)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    sub = parser.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run")
    run.add_argument("--config", type=Path, required=True)
    run.add_argument("--expect", type=Path, required=True)
    run.add_argument("--out", type=Path, default=None)
    run.set_defaults(func=run_replay)
    synth = sub.add_parser("synth")
    synth.add_argument("--image", type=Path, required=True)
    synth.add_argument("--plate-box", required=True, help="x,y,w,h in pixels")
    synth.add_argument("--out", type=Path, required=True)
    synth.add_argument("--frames", type=int, default=30)
    synth.add_argument("--fps", type=float, default=10.0)
    synth.set_defaults(func=run_synth)
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
