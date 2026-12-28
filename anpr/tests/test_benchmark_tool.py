"""tools/benchmark.py: timing statistics, and a small real run producing a well-formed report."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

from controlpark_anpr.models import ANPR_ROOT, MODELS_DIR, load_registry

_spec = importlib.util.spec_from_file_location("benchmark_tool", ANPR_ROOT / "tools" / "benchmark.py")
assert _spec and _spec.loader
benchmark = importlib.util.module_from_spec(_spec)
sys.modules["benchmark_tool"] = benchmark
_spec.loader.exec_module(benchmark)

D10 = ANPR_ROOT / "datasets" / "d10-openimages-v7-val-plates"


def test_summarize_reports_protocol_statistics() -> None:
    stats = benchmark.summarize([float(v) for v in range(1, 101)])
    assert (stats["n"], stats["p50"], stats["p95"], stats["p99"], stats["max"]) == (100, 50.0, 95.0, 99.0, 100.0)
    assert stats["mean"] == 50.5 and stats["throughput_per_s"] == round(1000 / 50.5, 2)
    assert benchmark.summarize([]) == {"n": 0}


def test_timed_discards_warmup_calls() -> None:
    calls: list[int] = []
    samples = benchmark.timed(lambda: calls.append(1), warmup=3, runs=5)
    assert len(calls) == 8 and len(samples) == 5 and all(s >= 0 for s in samples)


def test_power_state_is_recorded() -> None:
    state = benchmark.power_state()
    assert "on_ac" in state and "battery_percent" in state


def _ready() -> bool:
    registry = load_registry()
    return (D10 / "manifest.json").is_file() and all((MODELS_DIR / registry[m].file).is_file() for m in ("yolox-nano-coco", "yolo-v9-t-384-plate"))


@pytest.mark.integration
@pytest.mark.skipif(not _ready(), reason="D10 dataset or models not downloaded")
def test_accuracy_report_on_two_images(tmp_path: Path) -> None:
    out = tmp_path / "acc.json"
    code = benchmark.main(["accuracy", "--dataset", str(D10), "--allow-internal-evaluation-models", "--limit", "2",
                           "--vehicle-models", "yolox-nano-coco", "--plate-models", "yolo-v9-t-384-plate", "--out", str(out)])
    assert code == 0
    report = json.loads(out.read_text(encoding="utf-8"))
    assert report["report"] == "controlpark.anpr-benchmark/1" and report["machine_role"] == "dev-laptop"
    assert report["environment"]["fingerprint"] and report["dataset"]["images"] == 2
    assert "M3 (OCR) — dataset has no plate text" in report["not_available"]
    setups = report["plate"][0]["setups"]
    assert set(setups) == {"full-frame", "gt-vehicle-crops", "chain:yolox-nano-coco:vehicle-crops", "chain:yolox-nano-coco:full-frame",
                           "chain:yolox-nano-coco:full-frame-no-orphans"}
    assert set(report["vehicle"][0]["sweep"]) == {"0.1", "0.2", "0.3", "0.4", "0.5", "0.6", "0.7"}


def test_internal_evaluation_models_need_opt_in() -> None:
    from controlpark_anpr.models import ModelPolicyError

    with pytest.raises(ModelPolicyError):
        benchmark.main(["accuracy", "--dataset", "no-such-dir", "--vehicle-models", "yolox-nano-coco", "--plate-models", "yolo-v9-t-384-plate"])
