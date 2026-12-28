"""Evaluation-manifest schema and validator.

Fixtures are synthetic schema documents (source kind 'test-fixture'); they contain no real images or
plates and are never used as evaluation data.
"""

from __future__ import annotations

import copy
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from jsonschema import Draft202012Validator

from controlpark_anpr.manifest import load_schema, validate_manifest

ANPR_ROOT = Path(__file__).resolve().parents[1]


def fixture_manifest() -> dict[str, Any]:
    return {
        "schema": "controlpark.eval-manifest/1",
        "dataset": {
            "id": "schema-fixture",
            "name": "Schema test fixture (not a dataset)",
            "source": {"kind": "test-fixture"},
            "license": {"id": "LicenseRef-Test-Fixture", "status": "internal-only"},
        },
        "images": [
            {
                "image_id": "fx-0001",
                "file": "images/fx-0001.jpg",
                "sha256": "0" * 64,
                "width": 1920,
                "height": 1080,
                "capture": {
                    "date": None,
                    "camera_type": "phone",
                    "lighting": "daylight",
                    "location_type": "parking-entrance",
                },
                "vehicles": [
                    {
                        "vehicle_id": "v1",
                        "type": "car",
                        "bbox": [400, 200, 900, 700],
                        "viewpoint": "rear",
                        "angle": "straight",
                        "plate": {
                            "status": "visible",
                            "bbox": [780, 690, 220, 60],
                            "text_raw": "ABC 123",
                            "text_normalized": "ABC-123",
                            "human_readable": "yes",
                            "rows": 1,
                            "style": "unknown",
                            "conditions": ["clean"],
                        },
                    }
                ],
                "label_quality": "single-annotator",
            },
            {
                "image_id": "fx-0002",
                "file": "images/fx-0002.jpg",
                "sha256": "1" * 64,
                "width": 1280,
                "height": 720,
                "capture": {
                    "date": "2026-09-20",
                    "camera_type": "phone",
                    "lighting": "night-artificial",
                    "location_type": "street",
                },
                "vehicles": [
                    {
                        "vehicle_id": "v1",
                        "type": "motorcycle",
                        "bbox": None,
                        "viewpoint": "rear",
                        "plate": {"status": "missing"},
                    }
                ],
                "label_quality": "single-annotator",
            },
        ],
    }


def test_schema_is_valid_json_schema() -> None:
    Draft202012Validator.check_schema(load_schema())


def test_fixture_is_valid() -> None:
    assert validate_manifest(fixture_manifest()) == []


def test_unknown_values_are_allowed_rather_than_guessed() -> None:
    manifest = fixture_manifest()
    vehicle = manifest["images"][0]["vehicles"][0]
    vehicle["type"] = "unknown"
    vehicle["viewpoint"] = "unknown"
    vehicle["plate"] = {"status": "unknown", "text_raw": None, "text_normalized": None, "rows": None}
    manifest["images"][0]["capture"]["lighting"] = "unknown"
    assert validate_manifest(manifest) == []


def test_ignore_regions_are_optional_and_validated() -> None:
    manifest = fixture_manifest()
    manifest["images"][0]["ignore_regions"] = [{"bbox": [10, 10, 50, 50], "label": "Land vehicle"}]
    assert validate_manifest(manifest) == []


def _mutate(path: list[str | int], value: Any) -> dict[str, Any]:
    manifest = copy.deepcopy(fixture_manifest())
    target = manifest
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    return manifest


PLATE = ["images", 0, "vehicles", 0, "plate"]


@pytest.mark.parametrize(
    ("path", "value", "expected"),
    [
        (["schema"], "controlpark.eval-manifest/2", "schema"),
        (["images", 0, "vehicles", 0, "type"], "tractor", "schema"),
        (["images", 0, "capture", "lighting"], "bright", "schema"),
        ([*PLATE, "text_normalized"], "abc123", "schema"),
        ([*PLATE, "rows"], 3, "schema"),
        ([*PLATE, "conditions"], ["clean", "clean"], "schema"),
        ([*PLATE, "status"], "missing", "schema"),  # missing plate cannot carry bbox/text
        (["images", 0, "sha256"], "not-a-hash", "schema"),
        (["images", 0, "vehicles", 0, "bbox"], [1, 2, 3], "schema"),
        (["images", 0, "surprise"], True, "schema"),
        (["images", 1, "image_id"], "fx-0001", "duplicate image_id"),
        (["images", 0, "vehicles", 0, "bbox"], [1500, 200, 900, 700], "vehicle bbox exceeds"),
        ([*PLATE, "bbox"], [1800, 1000, 220, 90], "plate bbox exceeds"),
        ([*PLATE, "text_raw"], None, "text_normalized set without text_raw"),
        (["images", 0, "label_quality"], "unlabelled", "'unlabelled' but vehicles"),
        (["images", 0, "ignore_regions"], [{"bbox": [10, 10, 50, 50]}], "schema"),  # label required
        (["images", 0, "ignore_regions"], [{"bbox": [1900, 10, 50, 50], "label": "Land vehicle"}], "ignore region 'Land vehicle' exceeds"),
    ],
)
def test_invalid_manifests_are_rejected(path: list[str | int], value: Any, expected: str) -> None:
    errors = validate_manifest(_mutate(path, value))
    assert errors, "expected at least one error"
    assert any(expected in error for error in errors), errors


def test_file_checks_detect_missing_and_modified_files(tmp_path: Path) -> None:
    manifest = fixture_manifest()
    manifest["images"] = manifest["images"][:1]
    (tmp_path / "images").mkdir()
    image = tmp_path / "images" / "fx-0001.jpg"

    assert any("file not found" in e for e in validate_manifest(manifest, tmp_path))

    image.write_bytes(b"synthetic bytes")
    assert any("sha256 mismatch" in e for e in validate_manifest(manifest, tmp_path))

    manifest["images"][0]["sha256"] = hashlib.sha256(b"synthetic bytes").hexdigest()
    assert validate_manifest(manifest, tmp_path) == []


def test_validate_cli_exit_codes(tmp_path: Path) -> None:
    good = tmp_path / "good.json"
    good.write_text(json.dumps(fixture_manifest()), encoding="utf-8")
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(_mutate(["schema"], "nope")), encoding="utf-8")
    tool = str(ANPR_ROOT / "tools" / "validate_manifest.py")

    ok = subprocess.run([sys.executable, tool, str(good), "--no-files"], capture_output=True, text=True, check=False)
    assert ok.returncode == 0, ok.stdout + ok.stderr
    assert "2 images, 0 problems" in ok.stdout

    ko = subprocess.run([sys.executable, tool, str(bad), "--no-files"], capture_output=True, text=True, check=False)
    assert ko.returncode == 1
    assert "schema:" in ko.stdout
