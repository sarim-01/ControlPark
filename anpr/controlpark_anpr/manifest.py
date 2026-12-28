"""Validation of evaluation manifests (schema/evaluation-manifest.v1.schema.json).

JSON Schema covers structure and vocabularies; this module adds the cross-field rules a schema cannot
express. Errors are returned as readable strings so a labelling mistake is never silently accepted.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

SCHEMA_PATH = Path(__file__).resolve().parents[1] / "schema" / "evaluation-manifest.v1.schema.json"


def load_schema() -> dict[str, Any]:
    schema: dict[str, Any] = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
    return schema


def _schema_errors(manifest: Any) -> list[str]:
    validator = Draft202012Validator(load_schema())
    errors = []
    for error in sorted(validator.iter_errors(manifest), key=lambda e: list(e.absolute_path)):
        location = "/".join(str(part) for part in error.absolute_path) or "<root>"
        errors.append(f"schema: {location}: {error.message}")
    return errors


def _bbox_inside(bbox: list[int] | None, width: int, height: int) -> bool:
    if bbox is None:
        return True
    x, y, w, h = bbox
    return x + w <= width and y + h <= height


def _semantic_errors(manifest: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    seen_images: set[str] = set()
    for image in manifest["images"]:
        image_id = image["image_id"]
        where = f"image {image_id}"
        if image_id in seen_images:
            errors.append(f"{where}: duplicate image_id")
        seen_images.add(image_id)

        if image["label_quality"] == "unlabelled" and image["vehicles"]:
            errors.append(f"{where}: label_quality is 'unlabelled' but vehicles are annotated")

        for region in image.get("ignore_regions", []):
            if not _bbox_inside(region["bbox"], image["width"], image["height"]):
                errors.append(f"{where}: ignore region '{region['label']}' exceeds image bounds")

        seen_vehicles: set[str] = set()
        for vehicle in image["vehicles"]:
            vwhere = f"{where} vehicle {vehicle['vehicle_id']}"
            if vehicle["vehicle_id"] in seen_vehicles:
                errors.append(f"{vwhere}: duplicate vehicle_id")
            seen_vehicles.add(vehicle["vehicle_id"])
            if not _bbox_inside(vehicle.get("bbox"), image["width"], image["height"]):
                errors.append(f"{vwhere}: vehicle bbox exceeds image bounds")
            plate = vehicle["plate"]
            if not _bbox_inside(plate.get("bbox"), image["width"], image["height"]):
                errors.append(f"{vwhere}: plate bbox exceeds image bounds")
            if plate.get("text_normalized") and not plate.get("text_raw"):
                errors.append(f"{vwhere}: text_normalized set without text_raw")
    return errors


def validate_manifest(manifest: Any, dataset_dir: Path | None = None) -> list[str]:
    """Returns every problem found; an empty list means the manifest is valid.

    When `dataset_dir` is given, each referenced file must exist and match its sha256.
    """
    errors = _schema_errors(manifest)
    if errors:
        return errors  # cross-field rules assume a structurally valid document
    errors = _semantic_errors(manifest)
    if dataset_dir is not None:
        for image in manifest["images"]:
            path = dataset_dir / image["file"]
            if not path.is_file():
                errors.append(f"image {image['image_id']}: file not found: {image['file']}")
                continue
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != image["sha256"]:
                errors.append(f"image {image['image_id']}: sha256 mismatch for {image['file']}")
    return errors
