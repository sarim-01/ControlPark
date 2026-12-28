"""Reads the ground-truth plate crops of an evaluation manifest with a PP-OCR candidate (RapidOCR, ONNX Runtime).

    cd anpr/envs/ppocr
    uv run --frozen python read_plates.py --dataset ../../datasets/d1-kaggle-ubaid-pk-plates --candidate v5-en-mobile --out ../../reports/ppocr-v5-d1.json

Runs in this isolated environment (opencv-python); scoring happens in anpr/ with the shared metric code:
    uv run python tools/benchmark.py score-readings --dataset datasets/d1-kaggle-ubaid-pk-plates --readings reports/ppocr-v5-d1.json

Candidates (both Apache-2.0):
  v5-en-mobile   PP-OCRv5 English mobile recognizer (anpr/models/en_PP-OCRv5_rec_mobile.onnx, sha256-pinned)
  v6-small       PP-OCRv6 small recognizer bundled in the rapidocr 3.9.2 wheel
Both use the bundled PP-OCRv6 small text detector to split plates into lines (two-row plates cannot be read as one
line); lines are joined top-to-bottom. A crop where no line is found is recognized whole. Nothing is downloaded.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import sys
import time
from importlib import metadata
from pathlib import Path

import cv2
import numpy as np
from rapidocr import RapidOCR

HERE = Path(__file__).resolve().parent
MODELS = HERE.parents[1] / "models"
V5_EN = MODELS / "en_PP-OCRv5_rec_mobile.onnx"
V5_EN_SHA256 = "c3461add59bb4323ecba96a492ab75e06dda42467c9e3d0c18db5d1d21924be8"  # anpr/models/registry.json


def build_engine(candidate: str, threads: int | None) -> RapidOCR:
    params: dict[str, object] = {
        "Global.use_cls": False,
        "Global.text_score": 0.0,  # keep every line; acceptance is decided by the shared scoring code
        "Global.log_level": "error",
    }
    if threads:
        params["EngineConfig.onnxruntime.intra_op_num_threads"] = threads
    if candidate == "v5-en-mobile":
        digest = hashlib.sha256(V5_EN.read_bytes()).hexdigest()
        if digest != V5_EN_SHA256:
            raise SystemExit(f"{V5_EN.name}: sha256 mismatch ({digest}); run tools/fetch_models.py in anpr/")
        params["Rec.model_path"] = str(V5_EN)
    elif candidate != "v6-small":
        raise SystemExit(f"unknown candidate {candidate}")
    return RapidOCR(params=params)


def read_plate(engine: RapidOCR, crop: np.ndarray) -> dict[str, object]:
    pad_y, pad_x = max(4, crop.shape[0] // 8), max(4, crop.shape[1] // 16)
    padded = cv2.copyMakeBorder(crop, pad_y, pad_y, pad_x, pad_x, cv2.BORDER_REPLICATE)
    result = engine(padded, use_det=True, use_cls=False, use_rec=True)
    lines = []
    if result.txts:
        for box, text, score in zip(result.boxes, result.txts, result.scores, strict=True):
            ys, xs = np.asarray(box)[:, 1], np.asarray(box)[:, 0]
            lines.append((float(ys.mean()), float(xs.min()), text, float(score)))
    if not lines:  # detector found no line: recognize the whole crop as one line
        whole = engine(crop, use_det=False, use_cls=False, use_rec=True)
        lines = [(0.0, 0.0, text, float(score)) for text, score in zip(whole.txts or (), whole.scores or (), strict=True)]
    lines.sort(key=lambda line: (round(line[0] / max(1.0, crop.shape[0] / 4)), line[1]))
    return {"read": " ".join(text for _, _, text, _ in lines), "confidence": min((s for *_, s in lines), default=0.0),
            "lines": [{"text": t, "score": round(s, 4)} for _, _, t, s in lines]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--dataset", type=Path, required=True)
    parser.add_argument("--candidate", choices=("v5-en-mobile", "v6-small"), required=True)
    parser.add_argument("--threads", type=int, default=None)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args(argv)

    manifest = json.loads((args.dataset / "manifest.json").read_text(encoding="utf-8"))
    engine = build_engine(args.candidate, args.threads)
    readings: dict[str, dict[str, object]] = {}
    for image in manifest["images"]:
        frame = None
        for vehicle in image["vehicles"]:
            plate = vehicle["plate"]
            if not plate.get("text_normalized") or not plate.get("bbox"):
                continue
            if frame is None:
                frame = cv2.imread(str(args.dataset / image["file"]), cv2.IMREAD_COLOR)
            x, y, w, h = plate["bbox"]
            crop = np.ascontiguousarray(frame[y : y + h, x : x + w])
            started = time.perf_counter()
            reading = read_plate(engine, crop)
            reading["ms"] = round((time.perf_counter() - started) * 1000, 2)
            readings[f"{image['image_id']}#{vehicle['vehicle_id']}"] = reading
    times = sorted(r["ms"] for r in readings.values())  # type: ignore[misc]
    report = {
        "report": "controlpark.ocr-readings/1",
        "candidate": args.candidate,
        "dataset": manifest["dataset"]["id"],
        "environment": {"python": platform.python_version(), "platform": platform.platform(), "threads": args.threads,
                        **{name: metadata.version(name) for name in ("rapidocr", "onnxruntime", "opencv-python", "numpy")}},
        "pipeline": "bundled PP-OCRv6 small det → line split → rec (candidate) → lines joined top-to-bottom",
        "latency_ms_per_plate": {"n": len(times), "p50": times[len(times) // 2] if times else None,
                                 "p95": times[max(0, int(np.ceil(0.95 * len(times))) - 1)] if times else None,
                                 "note": "first call includes session warm-up; det+rec per plate, measured in this environment"},
        "readings": readings,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"{args.candidate}: {len(readings)} plates read → {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
