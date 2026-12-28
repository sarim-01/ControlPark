"""The PP-OCR environment works and stays isolated from the FastALPR environment. Downloads nothing."""

from __future__ import annotations

import importlib
import importlib.util
import sys
from importlib import metadata
from pathlib import Path

import pytest


def _installed(distribution: str) -> bool:
    try:
        metadata.version(distribution)
    except metadata.PackageNotFoundError:
        return False
    return True


def test_python_is_313() -> None:
    assert sys.version_info[:2] == (3, 13)


@pytest.mark.parametrize("module", ["rapidocr", "onnxruntime", "cv2", "numpy"])
def test_dependencies_import(module: str) -> None:
    importlib.import_module(module)


def test_uses_full_opencv_not_headless() -> None:
    assert _installed("opencv-python")
    assert not _installed("opencv-python-headless")


def test_fastalpr_stack_is_absent() -> None:
    for distribution in ("fast-alpr", "fast-plate-ocr", "open-image-models"):
        assert not _installed(distribution), distribution
    assert importlib.util.find_spec("fast_alpr") is None


def test_onnxruntime_matches_main_environment() -> None:
    assert metadata.version("onnxruntime") == "1.30.0"


def test_pp_ocrv5_mobile_models_are_configured() -> None:
    spec = importlib.util.find_spec("rapidocr")
    assert spec is not None and spec.origin is not None
    config = (Path(spec.origin).parent / "default_models.yaml").read_text(encoding="utf-8")
    for name in ("ch_PP-OCRv5_det_mobile", "ch_PP-OCRv5_rec_mobile"):
        assert name in config, name
    assert "modelscope.cn/models/RapidAI/RapidOCR" in config
