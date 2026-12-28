"""Builds a reproducible Open Images V7 validation subset for stage-level detection evaluation (M1/M2).

    uv run python tools/build_openimages_subset.py --count 200 --seed 20260919

Output: anpr/datasets/d10-openimages-v7-val-plates/{images/, manifest.json, attribution.csv, _meta/}
Licences: annotations CC BY 4.0 (Google LLC), images listed as CC BY 2.0 — author/licence/URL per image are
kept in attribution.csv. Internal evaluation only; NOT Pakistani data (register class D), never pooled
with Pakistani sets. Open Images has no plate text, lighting or viewpoint labels: those stay unknown/null.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import random
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

from controlpark_anpr.manifest import validate_manifest

ANPR_ROOT = Path(__file__).resolve().parents[1]
OUT = ANPR_ROOT / "datasets" / "d10-openimages-v7-val-plates"
META_URLS = {
    "classes.csv": "https://storage.googleapis.com/openimages/v7/oidv7-class-descriptions-boxable.csv",
    "validation-annotations-bbox.csv": "https://storage.googleapis.com/openimages/v5/validation-annotations-bbox.csv",
    "validation-images-with-rotation.csv": "https://storage.googleapis.com/openimages/2018_04/validation/validation-images-with-rotation.csv",
}
IMAGE_URL = "https://open-images-dataset.s3.amazonaws.com/validation/{}.jpg"
PLATE_CLASS = "Vehicle registration plate"
# Leaf vehicle classes only (parents like "Land vehicle" would double-count) → manifest vehicle type.
VEHICLE_CLASSES = {"Car": "car", "Taxi": "car", "Limousine": "car", "Van": "van", "Motorcycle": "motorcycle", "Bus": "bus", "Truck": "truck", "Ambulance": "van"}
# Parent classes box vehicles that have no leaf label; detections there are neither right nor wrong (M1b ignore regions).
IGNORE_CLASSES = {"Land vehicle", "Vehicle"}


def fetch(url: str, target: Path) -> None:
    if target.is_file():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "controlpark-dataset-builder"})
    with urllib.request.urlopen(request, timeout=120) as response:
        target.write_bytes(response.read())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--count", type=int, default=200)
    parser.add_argument("--seed", type=int, default=20260919)
    args = parser.parse_args(argv)

    meta = OUT / "_meta"
    for name, url in META_URLS.items():
        print(f"metadata: {name}")
        fetch(url, meta / name)
    names = {row[0]: row[1] for row in csv.reader((meta / "classes.csv").open(encoding="utf-8"))}
    wanted = {mid: label for mid, label in names.items() if label == PLATE_CLASS or label in VEHICLE_CLASSES}
    ignorable = {mid: label for mid, label in names.items() if label in IGNORE_CLASSES}

    boxes: dict[str, list[dict[str, str]]] = defaultdict(list)
    ignore_boxes: dict[str, list[dict[str, str]]] = defaultdict(list)
    bad: set[str] = set()
    with (meta / "validation-annotations-bbox.csv").open(encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            if row["LabelName"] in ignorable:
                ignore_boxes[row["ImageID"]].append({**row, "label": ignorable[row["LabelName"]]})
                continue
            label = wanted.get(row["LabelName"])
            if label is None:
                continue
            if row["IsGroupOf"] == "1" or row["IsDepiction"] == "1":
                bad.add(row["ImageID"])  # group boxes / drawings make per-instance metrics ambiguous
                continue
            boxes[row["ImageID"]].append({**row, "label": label})
    candidates = sorted(i for i, b in boxes.items() if i not in bad and any(x["label"] == PLATE_CLASS for x in b))
    rng = random.Random(args.seed)
    selected = sorted(rng.sample(candidates, min(args.count, len(candidates))))
    print(f"candidates with plate boxes: {len(candidates)}; selected: {len(selected)}")

    info = {}
    with (meta / "validation-images-with-rotation.csv").open(encoding="utf-8") as handle:
        for row in csv.DictReader(handle):
            if row["ImageID"] in selected:
                info[row["ImageID"]] = row

    images_meta = []
    with (OUT / "attribution.csv").open("w", encoding="utf-8", newline="") as attribution:
        writer = csv.writer(attribution)
        writer.writerow(["image_id", "original_url", "author", "license", "title"])
        for n, image_id in enumerate(selected, 1):
            path = OUT / "images" / f"{image_id}.jpg"
            fetch(IMAGE_URL.format(image_id), path)
            data = path.read_bytes()
            import cv2
            import numpy as np

            image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
            height, width = image.shape[:2]
            meta_row = info.get(image_id, {})
            writer.writerow([image_id, meta_row.get("OriginalURL", ""), meta_row.get("Author", ""), meta_row.get("License", ""), meta_row.get("Title", "")])

            def to_px(b: dict[str, str], width: int = width, height: int = height) -> list[int]:
                x1, x2 = float(b["XMin"]) * width, float(b["XMax"]) * width
                y1, y2 = float(b["YMin"]) * height, float(b["YMax"]) * height
                x, y = max(0, round(x1)), max(0, round(y1))
                return [x, y, max(1, min(width - x, round(x2 - x1))), max(1, min(height - y, round(y2 - y1)))]

            vehicles = [{"box": to_px(b), "type": VEHICLE_CLASSES[b["label"]], "plates": []} for b in boxes[image_id] if b["label"] in VEHICLE_CLASSES]
            orphan_plates = []
            for b in boxes[image_id]:
                if b["label"] != PLATE_CLASS:
                    continue
                plate = to_px(b)
                px, py, pw, ph = plate
                cx, cy = px + pw / 2, py + ph / 2
                owners = [v for v in vehicles if v["box"][0] <= cx <= v["box"][0] + v["box"][2] and v["box"][1] <= cy <= v["box"][1] + v["box"][3] and not v["plates"]]
                if owners:
                    min(owners, key=lambda v: v["box"][2] * v["box"][3])["plates"].append(plate)
                else:
                    orphan_plates.append(plate)
            entries = []
            for k, v in enumerate(vehicles, 1):
                plate_entry: dict[str, object] = {"status": "unknown"}
                if v["plates"]:
                    plate_entry = {"status": "visible", "bbox": v["plates"][0], "text_raw": None, "text_normalized": None,
                                   "human_readable": "unknown", "rows": None, "style": "unknown"}
                entries.append({"vehicle_id": f"v{k}", "type": v["type"], "bbox": v["box"], "viewpoint": "unknown", "plate": plate_entry})
            for k, plate in enumerate(orphan_plates, len(entries) + 1):
                # A plate whose vehicle is not boxed in Open Images: vehicle presence unknown, plate still counts for M2.
                entries.append({"vehicle_id": f"v{k}", "type": "unknown", "bbox": None, "viewpoint": "unknown",
                                "plate": {"status": "visible", "bbox": plate, "text_raw": None, "text_normalized": None, "human_readable": "unknown", "rows": None, "style": "unknown"}})
            images_meta.append({
                "image_id": f"oi-{image_id}",
                "file": f"images/{image_id}.jpg",
                "sha256": hashlib.sha256(data).hexdigest(),
                "width": width,
                "height": height,
                "capture": {"date": None, "camera_type": "unknown", "lighting": "unknown", "location_type": "unknown"},
                "vehicles": entries,
                "ignore_regions": [{"bbox": to_px(b), "label": b["label"]} for b in ignore_boxes[image_id]],
                "label_quality": "source-provided",
                "notes": "vehicle boxes: Open Images leaf classes; plates assigned to the smallest containing vehicle box",
            })
            if n % 25 == 0:
                print(f"  {n}/{len(selected)} images")

    manifest = {
        "schema": "controlpark.eval-manifest/1",
        "dataset": {
            "id": "d10-openimages-v7-val-plates",
            "name": f"Open Images V7 validation — {len(selected)} images with plate boxes (seed {args.seed})",
            "source": {"kind": "public-dataset", "url": "https://storage.googleapis.com/openimages/web/index.html", "register_id": "D10"},
            "license": {"id": "CC-BY-4.0 (annotations) / CC-BY-2.0 (images)", "status": "verified", "evidence": "https://storage.googleapis.com/openimages/web/factsfigures_v7.html"},
            # Open Images V7: "For the validation and test sets, we provide exhaustive box annotation for all object
            # instances, for all available positive image-level labels" (factsfigures_v7). Every selected image has a
            # plate box, so plates are exhaustive; vehicle classes may lack a positive label → vehicles are partial.
            "label_coverage": {"vehicles": "partial", "plates": "exhaustive"},
            "notes": "Non-Pakistani. Stage-level evidence (M1/M2) only; no plate text. Attribution in attribution.csv.",
        },
        "images": images_meta,
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1) + "\n", encoding="utf-8")
    problems = validate_manifest(manifest, OUT)
    n_vehicles = sum(1 for i in images_meta for v in i["vehicles"] if v["bbox"] is not None)
    n_plates = sum(1 for i in images_meta for v in i["vehicles"] if v["plate"].get("status") == "visible")
    print(f"manifest: {len(images_meta)} images, {n_vehicles} boxed vehicles, {n_plates} plates, {len(problems)} problems")
    for problem in problems[:10]:
        print("  ", problem)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
