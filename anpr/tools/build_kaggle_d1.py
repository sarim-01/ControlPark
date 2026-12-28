"""Builds the evaluation manifest for D1 (Kaggle ubaidp1049 "Pakistani Vehicle Number Plate (ANPR) Yolo", CC0-1.0).

    uvx kaggle==2.2.4 datasets download ubaidp1049/pakistani-vehicle-number-plate-anpr-yolo -p datasets/d1-kaggle-ubaid-pk-plates/_raw
    uv run python tools/build_kaggle_d1.py

Output: anpr/datasets/d1-kaggle-ubaid-pk-plates/{images/, manifest.json}. The source labels are plate boxes only
(YOLO class 0 = plate, checked visually), made by the author; vehicles are not boxed and some background plates are
unboxed, so label coverage is vehicles=none, plates=partial. Plate text is merged from `text_labels.csv` in the
dataset folder when present (our own annotation, recorded with its annotator); rows missing there stay null.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import sys
import zipfile
from pathlib import Path

import cv2
import numpy as np

from controlpark_anpr.manifest import validate_manifest
from controlpark_anpr.plates import normalize_plate

ANPR_ROOT = Path(__file__).resolve().parents[1]
OUT = ANPR_ROOT / "datasets" / "d1-kaggle-ubaid-pk-plates"
ARCHIVE = OUT / "_raw" / "pakistani-vehicle-number-plate-anpr-yolo.zip"
ARCHIVE_SHA256 = "3d872641d513aafaf8b0b9cde0f6f498e6c2b7f3a0c4a74ad1926808633bb209"  # downloaded 2026-09-19
TEXT_LABELS = OUT / "text_labels.csv"
AUDIT_STATUSES = {"CONFIRMED", "CORRECTED", "AMBIGUOUS", "PARTIAL", "UNREADABLE", "NON_STANDARD"}
# human_readable is derived from the audit status, so a plate whose text could not be established never enters
# the M3/M4 denominators: only CONFIRMED and CORRECTED carry usable ground-truth text.
READABILITY = {"CONFIRMED": "yes", "CORRECTED": "yes", "NON_STANDARD": "yes", "PARTIAL": "partial", "AMBIGUOUS": "partial", "UNREADABLE": "no"}


def yolo_to_bbox(line: str, width: int, height: int) -> list[int]:
    _cls, cx, cy, bw, bh = (float(v) for v in line.split())
    x1, y1 = max(0, round((cx - bw / 2) * width)), max(0, round((cy - bh / 2) * height))
    x2, y2 = min(width, round((cx + bw / 2) * width)), min(height, round((cy + bh / 2) * height))
    return [x1, y1, max(1, x2 - x1), max(1, y2 - y1)]


def read_text_labels() -> dict[tuple[str, int], dict[str, str]]:
    """Reads the labels and refuses any row without a valid audit status (Phase 2 mission A)."""
    if not TEXT_LABELS.is_file():
        return {}
    with TEXT_LABELS.open(encoding="utf-8", newline="") as handle:
        rows = {(row["image_id"], int(row["plate_index"])): row for row in csv.DictReader(handle)}
    unaudited = sorted(f"{i}#{k}" for (i, k), row in rows.items() if row.get("audit_status") not in AUDIT_STATUSES)
    if unaudited:
        raise ValueError(f"{TEXT_LABELS.name}: rows without a valid audit_status: {unaudited}")
    for (image_id, index), row in rows.items():
        expected = READABILITY[row["audit_status"]]
        if row["human_readable"] != expected:
            raise ValueError(f"{image_id}#{index}: human_readable={row['human_readable']} contradicts audit_status={row['audit_status']} (expected {expected})")
    return rows


def plate_entry(bbox: list[int], label: dict[str, str] | None) -> dict[str, object]:
    entry: dict[str, object] = {"status": "visible", "bbox": bbox, "text_raw": None, "text_normalized": None,
                                "human_readable": "unknown", "rows": None, "style": "unknown"}
    if label is None:
        return entry
    raw = label["text_raw"].strip() or None
    normalized = normalize_plate(raw) if raw else None
    if raw and label["human_readable"] == "yes" and normalized is None:
        raise ValueError(f"{label['image_id']}#{label['plate_index']}: readable text {raw!r} does not parse as a Pakistani plate")
    entry.update({"text_raw": raw, "text_normalized": normalized if label["human_readable"] == "yes" else None,
                  "human_readable": label["human_readable"], "rows": int(label["rows"]) if label["rows"] else None,
                  "style": label["style"] or "unknown"})
    if label["conditions"]:
        entry["conditions"] = label["conditions"].split("|")
    return entry


def main(argv: list[str] | None = None) -> int:
    argparse.ArgumentParser(description=__doc__.split("\n", 1)[0]).parse_args(argv)
    digest = hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()
    if digest != ARCHIVE_SHA256:
        print(f"archive sha256 mismatch: {digest}", file=sys.stderr)
        return 1
    labels = read_text_labels()
    annotators = sorted({row["annotator"] for row in labels.values() if row["annotator"]})
    images = []
    with zipfile.ZipFile(ARCHIVE) as archive:
        names = sorted((n for n in archive.namelist() if n.endswith(".jpg")), key=lambda n: int(Path(n).stem.split("_")[-1]))
        for name in names:
            stem = Path(name).stem
            data = archive.read(name)
            target = OUT / "images" / f"{stem}.jpg"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            image = cv2.imread(str(target), cv2.IMREAD_COLOR)  # the benchmark reads files this way (EXIF orientation applied)
            decoded = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            if image is None or decoded is None or image.shape != decoded.shape:
                raise RuntimeError(f"{stem}: decode mismatch between imread and imdecode")
            height, width = image.shape[:2]
            yolo = archive.read(f"labels/labels/{stem}.txt").decode("utf-8").split("\n")
            boxes = [yolo_to_bbox(line, width, height) for line in yolo if line.strip()]
            image_id = f"d1-{stem}"
            vehicles = [{"vehicle_id": f"p{k}", "type": "unknown", "bbox": None, "viewpoint": "unknown",
                         "plate": plate_entry(box, labels.get((image_id, k)))} for k, box in enumerate(boxes, 1)]
            labelled = any((image_id, k) in labels for k in range(1, len(boxes) + 1))
            images.append({
                "image_id": image_id,
                "file": f"images/{stem}.jpg",
                "sha256": hashlib.sha256(data).hexdigest(),
                "width": width,
                "height": height,
                "capture": {"date": None, "camera_type": "phone", "lighting": "unknown", "location_type": "unknown"},
                "vehicles": vehicles,
                "label_quality": "single-annotator" if labelled else "source-provided",
                **({"annotator": ", ".join(sorted({labels[(image_id, k)]["annotator"] for k in range(1, len(boxes) + 1) if (image_id, k) in labels}))} if labelled else {}),
                "notes": "plate boxes: dataset author (makesense.ai); plate text: see annotator" if labelled else "plate boxes: dataset author (makesense.ai)",
            })
    manifest = {
        "schema": "controlpark.eval-manifest/1",
        "dataset": {
            "id": "d1-kaggle-ubaid-pk-plates",
            "name": "Pakistani Vehicle Number Plate (ANPR) Yolo — Ubaid Ahmad (Kaggle)",
            "source": {"kind": "public-dataset", "url": "https://www.kaggle.com/datasets/ubaidp1049/pakistani-vehicle-number-plate-anpr-yolo", "register_id": "D1"},
            "license": {"id": "CC0-1.0", "status": "verified", "evidence": "Kaggle API dataset metadata licenses[0].name = CC0-1.0 (fetched 2026-09-19)"},
            "label_coverage": {"vehicles": "none", "plates": "partial"},
            "notes": "Pakistani phone photos, plate boxes by the author; vehicles not boxed; some background plates unboxed. "
                     "Every plate text carries an audit status (see text_labels.csv, Phase 2 mission A). "
                     + (f"Plate text annotated by: {', '.join(annotators)}." if annotators else "No plate text."),
        },
        "images": images,
    }
    problems = validate_manifest(manifest, OUT)
    import json

    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False), encoding="utf-8")
    plates = sum(len(i["vehicles"]) for i in images)
    texts = sum(1 for i in images for v in i["vehicles"] if v["plate"]["text_normalized"])
    print(f"manifest: {len(images)} images, {plates} plates, {texts} with normalized text, {len(problems)} problems")
    for problem in problems:
        print(f"  {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
