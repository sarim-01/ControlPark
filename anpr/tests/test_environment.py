"""Proves the Phase 0 environment is functional. No test here downloads a model or claims accuracy."""

from __future__ import annotations

import importlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

from controlpark_anpr import __version__
from controlpark_anpr.envinfo import (
    ROLES,
    SCHEMA,
    backend_problems,
    collect_environment,
)

ANPR_ROOT = Path(__file__).resolve().parents[1]


def test_project_package_imports() -> None:
    assert __version__ == "0.0.1"


def test_python_is_313() -> None:
    assert sys.version_info[:2] == (3, 13)


@pytest.mark.parametrize(
    "module",
    ["fast_alpr", "fast_plate_ocr", "open_image_models", "onnxruntime", "openvino", "cv2", "numpy", "psutil"],
)
def test_core_dependency_imports(module: str) -> None:
    importlib.import_module(module)


def test_not_contaminated_by_ppocr_environment() -> None:
    """rapidocr/opencv-python live in anpr/envs/ppocr; here they would overwrite FastALPR's cv2."""
    from importlib import metadata

    assert metadata.version("opencv-python-headless")
    for distribution in ("opencv-python", "opencv-contrib-python", "rapidocr", "paddleocr"):
        with pytest.raises(metadata.PackageNotFoundError):
            metadata.version(distribution)


def test_environment_is_collected() -> None:
    info = collect_environment()
    assert info["schema"] == SCHEMA
    assert info["machine_role"] == "dev-laptop"
    assert info["python"]["version"].startswith("3.13.")
    assert info["cpu"]["name"] and info["cpu"]["name"] != "unknown"
    assert info["cpu"]["logical_cpus"] >= 1
    assert info["cpu"]["physical_cores"] >= 1
    assert info["memory"]["total_gb"] > 0
    assert len(info["fingerprint"]) == 12
    for package in ("fast-alpr", "fast-plate-ocr", "open-image-models", "onnxruntime", "openvino"):
        assert info["packages"][package], package
    # OpenCV CPU features must be reported, never silently empty (regression: OpenCV 5 API change).
    assert "SSE" in info["backends"]["opencv"]["cpu_features"]


def test_environment_has_no_backend_problems() -> None:
    assert backend_problems(collect_environment()) == []


def test_fingerprint_is_stable_for_the_same_machine() -> None:
    assert collect_environment()["fingerprint"] == collect_environment()["fingerprint"]


def test_unknown_role_is_rejected() -> None:
    with pytest.raises(ValueError):
        collect_environment("n100")  # roles are explicit; see ROLES
    assert "site-box" in ROLES


def test_envcheck_cli_runs_and_writes_json(tmp_path: Path) -> None:
    out = tmp_path / "env.json"
    result = subprocess.run(
        [sys.executable, str(ANPR_ROOT / "tools" / "envcheck.py"), "--json", str(out)],
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "must not be presented as site-box" in result.stdout
    report = json.loads(out.read_text(encoding="utf-8"))
    assert report["schema"] == SCHEMA
    assert report["fingerprint"] in result.stdout


def test_dependency_license_tool_runs() -> None:
    result = subprocess.run(
        [sys.executable, str(ANPR_ROOT / "tools" / "dependency_licenses.py")],
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "| onnxruntime |" in result.stdout
