"""Inference backends actually execute on this CPU.

Uses a tiny model built in memory (y = x·W + b), so no weights are downloaded. This proves the
runtimes work here; it says nothing about ANPR speed or accuracy.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import openvino as ov
import pytest
from onnx import TensorProto, helper, numpy_helper

W = np.arange(12, dtype=np.float32).reshape(4, 3) / 10
B = np.array([1.0, -1.0, 0.5], dtype=np.float32)
X = np.array([[1.0, 2.0, 3.0, 4.0], [0.0, -1.0, 0.5, 2.0]], dtype=np.float32)
EXPECTED = X @ W + B


@pytest.fixture(scope="module")
def tiny_onnx(tmp_path_factory: pytest.TempPathFactory) -> Path:
    graph = helper.make_graph(
        [
            helper.make_node("MatMul", ["x", "w"], ["xw"]),
            helper.make_node("Add", ["xw", "b"], ["y"]),
        ],
        "tiny_linear",
        inputs=[helper.make_tensor_value_info("x", TensorProto.FLOAT, [None, 4])],
        outputs=[helper.make_tensor_value_info("y", TensorProto.FLOAT, [None, 3])],
        initializer=[numpy_helper.from_array(W, "w"), numpy_helper.from_array(B, "b")],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)])
    model.ir_version = 9
    onnx.checker.check_model(model)
    path = tmp_path_factory.mktemp("models") / "tiny_linear.onnx"
    onnx.save(model, path)
    return path


def test_onnxruntime_cpu_executes(tiny_onnx: Path) -> None:
    session = ort.InferenceSession(str(tiny_onnx), providers=["CPUExecutionProvider"])
    assert session.get_providers() == ["CPUExecutionProvider"]
    (y,) = session.run(None, {"x": X})
    np.testing.assert_allclose(y, EXPECTED, rtol=1e-6)


def test_openvino_cpu_executes_same_onnx(tiny_onnx: Path) -> None:
    core = ov.Core()
    compiled = core.compile_model(str(tiny_onnx), "CPU")
    y = compiled(X)[compiled.output(0)]
    np.testing.assert_allclose(y, EXPECTED, rtol=1e-5)


def test_opencv_basic_image_ops() -> None:
    import cv2

    image = np.zeros((48, 96, 3), dtype=np.uint8)
    cv2.rectangle(image, (10, 10), (60, 30), (255, 255, 255), thickness=-1)
    resized = cv2.resize(image, (128, 64), interpolation=cv2.INTER_LINEAR)
    assert resized.shape == (64, 128, 3)
    ok, encoded = cv2.imencode(".png", resized)
    assert ok
    decoded = cv2.imdecode(encoded, cv2.IMREAD_COLOR)
    assert np.array_equal(decoded, resized)
